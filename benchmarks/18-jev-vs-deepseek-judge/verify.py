"""离线复核 P1-8 现役 Jev (openrouter-decisions) vs DeepSeek (local-http) Judge 20 题配对对照（无需 API 密钥）。"""
import hashlib
import json
import math
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def read_lines(path: Path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def percentile(values, pct):
    if not values:
        return None
    ordered = sorted(values)
    idx = max(0, min(len(ordered) - 1, math.ceil(len(ordered) * pct) - 1))
    return round(ordered[idx], 1)


def latency_stats(values):
    if not values:
        return {}
    ordered = sorted(values)
    mid = len(ordered) // 2
    median = ordered[mid] if len(ordered) % 2 == 1 else (ordered[mid - 1] + ordered[mid]) / 2
    return {
        "mean_ms": round(sum(ordered) / len(ordered), 1),
        "median_ms": round(median, 1),
        "p95_ms": percentile(ordered, 0.95),
        "min_ms": round(ordered[0], 1),
        "max_ms": round(ordered[-1], 1),
    }


def calc_catalog_usd(rows, rates):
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

    source = HERE.parent / "06-long-harness-tasks" / "usage-samples.jsonl"
    assert hashlib.sha256(source.read_bytes()).hexdigest() == protocol["source_usage_samples_sha256"]

    oracle = {c["id"]: {"family": c["family"], "expected": c["expected"], "options": c["options"]} for c in protocol["cases"]}
    oracle_bytes = (json.dumps(oracle, ensure_ascii=False, indent=2) + "\n").encode("utf-8")
    assert hashlib.sha256(oracle_bytes).hexdigest() == protocol["oracle_sha256"]

    assert [r["seq"] for r in requests] == list(range(1, len(requests) + 1))
    jev_reqs = [r for r in requests if r["scenario"] == "jev"]
    ds_reqs = [r for r in requests if r["scenario"] == "deepseek"]
    guard_reqs = [r for r in requests if r["scenario"] == "jev-guardrail"]
    assert len(jev_reqs) == len(ds_reqs) == protocol["case_count"] == 20
    assert len(guard_reqs) == 1
    assert all(r["http"] == 200 for r in requests)

    # Reconcile ledgers & Session Log v4 counts
    jev_api_usd = float(sum(Decimal(str(r["api_usd"])) for r in jev_reqs))
    ds_catalog_usd = calc_catalog_usd(ds_reqs, protocol["arms"]["deepseek"]["rates_usd_per_1m"])
    jev_ledger = evidence["ledgers"]["jev"]
    ds_ledger = evidence["ledgers"]["deepseek"]

    assert jev_ledger["state"]["requests"] == 20
    assert jev_ledger["state"]["unsettledTerminal"] == 0 and not jev_ledger["state"]["overrun"] and not jev_ledger["state"]["frozen"]
    assert jev_ledger["sessionJudgeRequests"] == 20 and jev_ledger["sessionAuxResponses"] == 20
    assert abs(jev_ledger["state"]["settledUsd"] - jev_api_usd) < 1e-9

    assert ds_ledger["state"]["requests"] == 20
    assert ds_ledger["state"]["unsettledTerminal"] == 0 and not ds_ledger["state"]["overrun"] and not ds_ledger["state"]["frozen"]
    assert ds_ledger["sessionJudgeRequests"] == 20 and ds_ledger["sessionAuxResponses"] == 20
    assert abs(ds_ledger["state"]["settledUsd"] - ds_catalog_usd) < 1e-9

    # Verify guardrail sub-test
    g = evidence["guardrail"]
    guardrail_passed = (
        g["call1Metering"]["cost"] == "api-reported"
        and g["call2BlockedByBudgetLedger"] is True
        and g["httpRequestsSentForCall2"] == 0
        and g["ledgerState"]["requests"] == 1
        and g["ledgerState"]["unsettledTerminal"] == 0
        and not g["ledgerState"]["overrun"]
    )

    # Verify accuracy & disagreements per family
    families = {}
    jev_correct = ds_correct = 0
    jev_api_reported_count = 0
    disagreements = []
    for i, pair in enumerate(evidence["pairs"]):
        expected_order = ["jev", "deepseek"] if i % 2 == 0 else ["deepseek", "jev"]
        assert pair["order"] == expected_order
        fam = pair["family"]
        families.setdefault(fam, {"total": 0, "jev_correct": 0, "deepseek_correct": 0})
        families[fam]["total"] += 1
        j_ok = pair["jev"]["ok"] and pair["jev"]["choice"] == pair["expected"]
        d_ok = pair["deepseek"]["ok"] and pair["deepseek"]["choice"] == pair["expected"]
        if pair["jev"].get("metering", {}).get("cost") == "api-reported":
            jev_api_reported_count += 1
        if j_ok:
            jev_correct += 1
            families[fam]["jev_correct"] += 1
        if d_ok:
            ds_correct += 1
            families[fam]["deepseek_correct"] += 1
        if not j_ok or not d_ok:
            disagreements.append({
                "id": pair["id"],
                "family": fam,
                "expected": pair["expected"],
                "jev": pair["jev"]["choice"],
                "deepseek": pair["deepseek"]["choice"],
            })

    cost_delta_pct = round(((jev_api_usd - ds_catalog_usd) / ds_catalog_usd) * 100, 2) if ds_catalog_usd > 0 else None
    jev_lat = latency_stats([r["latency_ms"] for r in jev_reqs])
    ds_lat = latency_stats([r["latency_ms"] for r in ds_reqs])

    return {
        "passed": guardrail_passed and jev_api_reported_count == 20,
        "cases": len(evidence["pairs"]),
        "resolved_models": {
            "jev": sorted({r["response_model"] for r in jev_reqs}),
            "deepseek": sorted({r["response_model"] for r in ds_reqs}),
        },
        "accuracy": {
            "jev": {"correct": jev_correct, "total": 20, "pct": round(jev_correct / 20 * 100, 1)},
            "deepseek": {"correct": ds_correct, "total": 20, "pct": round(ds_correct / 20 * 100, 1)},
            "by_family": families,
            "misses_or_disagreements": disagreements,
        },
        "cost_usd": {
            "jev_api_reported": round(jev_api_usd, 9),
            "deepseek_frozen_catalog": round(ds_catalog_usd, 9),
            "jev_vs_deepseek_pct": cost_delta_pct,
        },
        "tokens": {
            "jev": {
                "input": sum(r["input"] for r in jev_reqs),
                "output": sum(r["output"] for r in jev_reqs),
            },
            "deepseek": {
                "input": sum(r["input"] for r in ds_reqs),
                "cache_read": sum(r["cache_read"] for r in ds_reqs),
                "output": sum(r["output"] for r in ds_reqs),
            },
        },
        "latency": {
            "jev": jev_lat,
            "deepseek": ds_lat,
        },
        "ledger_reconciliation": {
            "jev_settled_exact": True,
            "jev_api_reported_calls": jev_api_reported_count,
            "deepseek_settled_exact": True,
            "guardrail_passed": guardrail_passed,
        },
    }


if __name__ == "__main__":
    print(json.dumps(verify(), ensure_ascii=False, indent=2))
