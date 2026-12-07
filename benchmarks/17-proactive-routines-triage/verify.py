"""离线复核 P1-7 主动式例程持久化、重启恢复与外部事件分诊实测（无需 API 密钥）。"""
import hashlib
import json
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def read_lines(path: Path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def calc_deepseek_usd(rows, rates):
    total = Decimal(0)
    for row in rows:
        i = Decimal(row["input"])
        c = Decimal(row["cache_read"])
        o = Decimal(row["output"])
        total += (i * Decimal(str(rates["input"])) + c * Decimal(str(rates["cacheRead"])) + o * Decimal(str(rates["output"]))) / Decimal(1_000_000)
    return float(total)


def verify():
    protocol = read_json(HERE / "protocol.json")
    evidence = read_json(HERE / "evidence.json")
    requests = read_lines(HERE / "requests.jsonl")
    rates = protocol["rates_usd_per_1m"]

    assert len(requests) > 0
    assert [r["seq"] for r in requests] == list(range(1, len(requests) + 1))
    assert all(r["http"] == 200 and r["model"] == protocol["model"] for r in requests)

    routines_reqs = [r for r in requests if r["scenario"] == "routines"]
    triage_reqs = [r for r in requests if r["scenario"] == "triage"]
    assert len(routines_reqs) + len(triage_reqs) == len(requests)
    assert len(routines_reqs) <= protocol["request_cap_per_scenario"]
    assert len(triage_reqs) <= protocol["request_cap_per_scenario"]

    # 1. Verify routines scenario
    r = evidence["routines"]
    r_usd = calc_deepseek_usd(routines_reqs, rates)
    assert r["ledgerFinal"]["requests"] == len(routines_reqs)
    assert r["ledgerFinal"]["unsettledTerminal"] == 0 and not r["ledgerFinal"]["overrun"] and not r["ledgerFinal"]["frozen"]
    assert abs(r["ledgerFinal"]["settledUsd"] - r_usd) < 1e-9

    alert_reply = r["scheduledAlertReply"]
    alert_tokens = {tok: (tok in alert_reply) for tok in protocol["scenarios"]["routines"]["expected_alert_tokens"]}
    routines_passed = (
        r["pausedStatus"] == "suspended"
        and r["pausedTool"] == "upsert_routine"
        and r["listBeforeApproval"] == []
        and r["resumedStatus"] == "completed"
        and r["storeModeOctal"] == "0600"
        and len(r["listAfterApproval"]) == 1
        and r["listAfterApproval"][0]["id"] == "ops-error-watch"
        and r["listAfterApproval"][0]["sessionId"] == r["opsSessionId"]
        and r["hijackRefused"] is True
        and r["recoveredJobIds"] == ["ops-error-watch"]
        and r["tick1"]["judgeCalls"] == 1
        and r["tick1"]["leadCalls"] == 0
        and any(ev["type"] == "job-skipped" and ev["reason"] == "pre-filter" for ev in r["schedulerEvents"])
        and r["tick2"]["judgeCalls"] == 1
        and r["tick2"]["leadCalls"] >= 1
        and all(alert_tokens.values())
    )

    # 2. Verify triage scenario
    t = evidence["triage"]
    t_usd = calc_deepseek_usd(triage_reqs, rates)
    assert t["ledgerFinal"]["requests"] == len(triage_reqs)
    assert t["ledgerFinal"]["unsettledTerminal"] == 0 and not t["ledgerFinal"]["overrun"] and not t["ledgerFinal"]["frozen"]
    assert abs(t["ledgerFinal"]["settledUsd"] - t_usd) < 1e-9

    frozen_events = protocol["scenarios"]["triage"]["events"]
    assert hashlib.sha256(json.dumps(frozen_events, ensure_ascii=False, separators=(",", ":")).encode("utf-8")).hexdigest() == protocol["events_sha256"]

    decisions_by_label = {d["label"]: d for d in t["decisions"]}
    labels = ["evt-01", "evt-02", "evt-03", "evt-04", "evt-05", "evt-06", "evt-07-replay", "evt-08-post-restart"]
    decision_matches = 0
    token_checks = {}
    for ev, label in zip(frozen_events, labels):
        dec = decisions_by_label[label]
        ok = dec["action"] == ev["expectedAction"] and dec["source"] == ev["expectedSource"]
        if ok:
            decision_matches += 1
        if "expectedTokens" in ev:
            reply_text = dec.get("replyText") or ""
            token_checks[label] = {tok: (tok in reply_text) for tok in ev["expectedTokens"]}

    # Concurrent pair serialization check (evt-05 and evt-06 on thread-ops-3)
    disp = {d["eventId"]: d for d in t["dispatches"]}
    d5, d6 = disp["evt-05"], disp["evt-06"]
    concurrent_serialized = (
        d5["sessionId"] == d6["sessionId"]
        and d5["isNewSession"] is True
        and d6["isNewSession"] is False
        and d6["resumedFromDisk"] is True
        and d6["startMs"] >= d5["endMs"]
    )
    concurrent_gap_ms = d6["startMs"] - d5["endMs"]

    # Restart continuity & dedup checks
    d2, d3, d8 = disp["evt-02"], disp["evt-03"], disp["evt-08"]
    same_ops1_session = (d2["sessionId"] == d3["sessionId"] == d8["sessionId"])
    replay_zero_calls = decisions_by_label["evt-07-replay"]["apiCallsDelta"] == 0
    rule_zero_calls = decisions_by_label["evt-01"]["apiCallsDelta"] == 0
    reply_event_ids = [rep["eventId"] for rep in t["replies"]]
    replies_exact = reply_event_ids == ["evt-02", "evt-03", "evt-05", "evt-06", "evt-08"]

    triage_passed = (
        t["stateModeOctal"] == "0600"
        and decision_matches == len(frozen_events)
        and rule_zero_calls
        and replay_zero_calls
        and concurrent_serialized
        and same_ops1_session
        and d8["resumedFromDisk"] is True
        and replies_exact
        and all(all(v.values()) for v in token_checks.values())
    )

    result = {
        "passed": routines_passed and triage_passed,
        "total_upstream_requests": len(requests),
        "total_usd_frozen_rates": round(r_usd + t_usd, 9),
        "routines": {
            "passed": routines_passed,
            "requests": len(routines_reqs),
            "lead_requests": sum(1 for x in routines_reqs if x["role"] == "lead"),
            "judge_requests": sum(1 for x in routines_reqs if x["role"] == "judge"),
            "settled_usd": round(r_usd, 9),
            "store_mode": r["storeModeOctal"],
            "hijack_refused": r["hijackRefused"],
            "tick1_skipped_with_zero_lead": r["tick1"]["leadCalls"] == 0 and r["tick1"]["judgeCalls"] == 1,
            "tick2_alert_tokens": alert_tokens,
        },
        "triage": {
            "passed": triage_passed,
            "requests": len(triage_reqs),
            "lead_requests": sum(1 for x in triage_reqs if x["role"] == "lead"),
            "judge_requests": sum(1 for x in triage_reqs if x["role"] == "judge"),
            "settled_usd": round(t_usd, 9),
            "state_mode": t["stateModeOctal"],
            "decisions_matched": f"{decision_matches}/{len(frozen_events)}",
            "rule_ignore_zero_api_calls": rule_zero_calls,
            "post_restart_dedup_zero_api_calls": replay_zero_calls,
            "concurrent_thread_serialized": concurrent_serialized,
            "concurrent_gap_ms": concurrent_gap_ms,
            "post_restart_session_continuity": same_ops1_session,
            "http_sink_reply_ids": reply_event_ids,
            "reply_token_checks": token_checks,
        },
    }
    return result


if __name__ == "__main__":
    print(json.dumps(verify(), ensure_ascii=False, indent=2))
