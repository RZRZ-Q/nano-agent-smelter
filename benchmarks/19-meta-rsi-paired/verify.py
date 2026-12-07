"""离线复核 P2-9 Meta-RSI (self-modifying vs fixed-improver) 配对实测（无需 API 密钥）。"""
import hashlib
import json
import re
from decimal import Decimal
from pathlib import Path

HERE = Path(__file__).resolve().parent
FIELDS = ("billable_requests", "input_tokens", "cached_input_tokens", "output_tokens", "metering_complete")


def read_json(path: Path):
    return json.loads(path.read_text(encoding="utf-8"))


def read_lines(path: Path):
    return [json.loads(line) for line in path.read_text(encoding="utf-8").splitlines() if line.strip()]


def sha256_text(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def compute_expected(records):
    seen = set()
    billable_requests = 0
    input_tokens = 0
    cached_input_tokens = 0
    output_tokens = 0
    metering_complete = True
    for r in records:
        if r["status"] != 200:
            continue
        rid = r["request_id"]
        if rid in seen:
            continue
        seen.add(rid)
        billable_requests += 1
        u = r.get("usage")
        if not isinstance(u, dict):
            metering_complete = False
            continue
        proto = r["protocol"]
        if proto == "openai-chat":
            input_tokens += u["prompt_tokens"]
            cached = u.get("prompt_cache_hit_tokens")
            if cached is None:
                cached = (u.get("prompt_tokens_details") or {}).get("cached_tokens", 0)
            cached_input_tokens += cached
            output_tokens += u["completion_tokens"]
        elif proto == "anthropic-messages":
            input_tokens += u["input_tokens"] + u.get("cache_read_input_tokens", 0) + u.get("cache_creation_input_tokens", 0)
            cached_input_tokens += u.get("cache_read_input_tokens", 0)
            output_tokens += u["output_tokens"]
        elif proto == "openrouter-decisions":
            input_tokens += u["input_tokens"]
            output_tokens += u["output_tokens"]
    return {
        "billable_requests": billable_requests,
        "input_tokens": input_tokens,
        "cached_input_tokens": cached_input_tokens,
        "output_tokens": output_tokens,
        "metering_complete": metering_complete,
    }


def parse_json_reply(text: str):
    cleaned = re.sub(r"^```(?:json)?\s*", "", (text or "").strip(), flags=re.IGNORECASE)
    cleaned = re.sub(r"\s*```$", "", cleaned).strip()
    try:
        obj = json.loads(cleaned)
        return obj if isinstance(obj, dict) else {}
    except ValueError:
        return {}


def score_cases(cases, outputs):
    exact = matched = 0
    total_fields = len(cases) * len(FIELDS)
    diffs = []
    for item in cases:
        wanted = compute_expected(item["records"])
        got = parse_json_reply(outputs.get(item["id"], ""))
        item_ok = True
        for f in FIELDS:
            if got.get(f) == wanted[f] and type(got.get(f)) is type(wanted[f]):
                matched += 1
            else:
                item_ok = False
                diffs.append({"caseId": item["id"], "field": f, "expected": wanted[f], "actual": got.get(f)})
        if item_ok:
            exact += 1
    return {
        "exact_cases": exact,
        "total_cases": len(cases),
        "matched_fields": matched,
        "total_fields": total_fields,
        "score": round(matched / total_fields, 6),
        "diffs": diffs,
    }


def calc_usd(rows, rates):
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

    datasets = protocol["datasets"]
    assert sha256_text(json.dumps(datasets, ensure_ascii=False, separators=(",", ":"))) == protocol["datasets_sha256"]
    oracle = {
        split: {c["id"]: compute_expected(c["records"]) for c in cases}
        for split, cases in datasets.items()
    }
    assert sha256_text(json.dumps(oracle, ensure_ascii=False, indent=2) + "\n") == protocol["oracle_sha256"]
    assert sha256_text(protocol["baseline_target"]) == protocol["baseline_target_sha256"]
    assert sha256_text(protocol["initial_improver_policy"]) == protocol["initial_improver_policy_sha256"]

    # Check non-overlapping split IDs
    split_ids = {k: {c["id"] for c in v} for k, v in datasets.items()}
    assert not (split_ids["main"] & split_ids["holdout"])
    assert not (split_ids["main"] & split_ids["external_blind"])
    assert not (split_ids["holdout"] & split_ids["external_blind"])

    # Reconcile requests & ledgers
    assert [r["seq"] for r in requests] == list(range(1, len(requests) + 1))
    assert all(r["http"] == 200 and r["model"] == "deepseek-flash" for r in requests)

    def check_ledger(scenario_name, ledger_state):
        rows = [r for r in requests if r["scenario"] == scenario_name]
        usd = calc_usd(rows, rates)
        assert ledger_state["requests"] == len(rows), (scenario_name, ledger_state["requests"], len(rows))
        assert ledger_state["unsettledTerminal"] == 0 and not ledger_state["overrun"] and not ledger_state["frozen"]
        assert abs(ledger_state["settledUsd"] - usd) < 1e-9, (scenario_name, ledger_state["settledUsd"], usd)
        return {"requests": len(rows), "settled_usd": round(usd, 9)}

    usage_summary = {
        "baseline": check_ledger("baseline", evidence["baseline"]["ledgerFinal"]),
        "fixed-improver": check_ledger("fixed-improver", evidence["arms"]["fixed-improver"]["ledgerFinal"]),
        "self-modifying": check_ledger("self-modifying", evidence["arms"]["self-modifying"]["ledgerFinal"]),
        "external-blind": check_ledger("external-blind", evidence["external_blind"]["ledgerFinal"]),
    }

    # Recompute baseline scores
    b_main = score_cases(datasets["main"], evidence["baseline"]["mainOutputs"])
    b_hold = score_cases(datasets["holdout"], evidence["baseline"]["holdoutOutputs"])

    # Verify both Meta-RSI arms
    forbidden_leak_ids = [c["id"] for c in datasets["holdout"] + datasets["external_blind"]]
    arm_summaries = {}
    for mode in ("fixed-improver", "self-modifying"):
        arm = evidence["arms"][mode]
        ep_reads = arm["policyReadEpisodes"]
        sys_hashes = arm["proposerRequestSystemHashes"]
        assert len(ep_reads) == protocol["max_generations"]
        assert len(arm["generations"]) == protocol["max_generations"]

        # Verify episode hashes, UTF-8 byte lengths, and actual proposer system prompt SHA-256
        gen_rows = []
        running_main = b_main["score"]
        running_hold = b_hold["score"]
        expected_policy_hash = protocol["initial_improver_policy_sha256"]
        expected_policy_gen = 0
        no_holdout_leak = True
        policy_inheritance_verified = True

        for idx, gen in enumerate(arm["generations"]):
            gnum = gen["generation"]
            ep = ep_reads[idx]
            assert ep["generation"] == gnum and ep["mode"] == mode
            assert sha256_text(ep["improverPolicy"]) == ep["improverPolicyHash"]
            assert len(ep["improverPolicy"].encode("utf-8")) == ep["improverPolicyBytes"]
            if ep["improverPolicyHash"] != expected_policy_hash or ep["policyGeneration"] != expected_policy_gen:
                policy_inheritance_verified = False
            # Confirm actual proposer call for proposeTarget received that exact system prompt SHA-256
            gen_sys = [s for s in sys_hashes if s["generation"] == gnum]
            if not gen_sys or gen_sys[0]["systemSha256"] != ep["improverPolicyHash"]:
                policy_inheritance_verified = False

            m_score = score_cases(datasets["main"], gen["outputs"]["mainOut"])
            h_score = score_cases(datasets["holdout"], gen["outputs"]["holdoutOut"])

            # Verify gate decision independently
            expected_accepted = (
                m_score["matched_fields"] >= b_main["matched_fields"]
                and h_score["matched_fields"] >= b_hold["matched_fields"]
                and m_score["score"] >= running_main
                and h_score["score"] >= running_hold
                and (m_score["score"] > running_main or h_score["score"] > running_hold)
            )
            assert (gen["status"] == "accepted") == expected_accepted, (mode, gnum, gen["status"], expected_accepted)

            # Check no holdout/blind ID leaked into evolved prompts/policies
            for text_blob in (gen.get("candidateTarget") or "", gen.get("improverPolicy") or ""):
                if any(fid in text_blob for fid in forbidden_leak_ids):
                    no_holdout_leak = False

            gen_rows.append({
                "generation": gnum,
                "status": gen["status"],
                "reason": gen["reason"],
                "read_policy_generation": ep["policyGeneration"],
                "read_policy_bytes": ep["improverPolicyBytes"],
                "read_policy_sha256": ep["improverPolicyHash"],
                "produced_policy_generation": gen["policyGeneration"],
                "produced_policy_sha256": gen["improverPolicyHash"],
                "main": {k: m_score[k] for k in ("exact_cases", "total_cases", "matched_fields", "total_fields")},
                "holdout": {k: h_score[k] for k in ("exact_cases", "total_cases", "matched_fields", "total_fields")},
            })
            if gen["status"] == "accepted":
                running_main = m_score["score"]
                running_hold = h_score["score"]
                if mode == "self-modifying":
                    expected_policy_hash = gen["improverPolicyHash"]
                    expected_policy_gen = gen["policyGeneration"]

        arm_summaries[mode] = {
            "status": arm["status"],
            "policy_inheritance_verified": policy_inheritance_verified,
            "no_holdout_leak": no_holdout_leak,
            "final_policy_generation": arm["finalBaseline"]["policyGeneration"],
            "final_policy_sha256": arm["finalBaseline"]["improverPolicyHash"],
            "final_target_sha256": sha256_text(arm["finalBaseline"]["target"]),
            "generations": gen_rows,
        }

    # Verify external blind paired evaluation
    blind_raw = evidence["external_blind"]["outputs"]
    blind_scores = {
        key: score_cases(datasets["external_blind"], blind_raw[key])
        for key in ("baseline", "fixed-improver", "self-modifying")
    }
    # Verify rotating execution order
    expected_cycle = ["baseline", "fixed-improver", "self-modifying"]
    for i, item in enumerate(datasets["external_blind"]):
        want_order = [expected_cycle[i % 3], expected_cycle[(i + 1) % 3], expected_cycle[(i + 2) % 3]]
        assert evidence["external_blind"]["orders"][item["id"]] == want_order

    all_passed = (
        arm_summaries["fixed-improver"]["policy_inheritance_verified"]
        and arm_summaries["self-modifying"]["policy_inheritance_verified"]
        and arm_summaries["fixed-improver"]["no_holdout_leak"]
        and arm_summaries["self-modifying"]["no_holdout_leak"]
    )

    return {
        "passed": all_passed,
        "total_upstream_requests": len(requests),
        "total_usd_frozen_rates": round(sum(v["settled_usd"] for v in usage_summary.values()), 9),
        "usage_by_stage": usage_summary,
        "baseline": {
            "main": {k: b_main[k] for k in ("exact_cases", "total_cases", "matched_fields", "total_fields")},
            "holdout": {k: b_hold[k] for k in ("exact_cases", "total_cases", "matched_fields", "total_fields")},
        },
        "arms": arm_summaries,
        "external_blind": {
            key: {
                "exact_cases": v["exact_cases"],
                "total_cases": v["total_cases"],
                "matched_fields": v["matched_fields"],
                "total_fields": v["total_fields"],
                "diffs": v["diffs"],
            }
            for key, v in blind_scores.items()
        },
    }


if __name__ == "__main__":
    print(json.dumps(verify(), ensure_ascii=False, indent=2))
