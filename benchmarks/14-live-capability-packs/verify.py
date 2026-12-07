"""用冻结的请求数据和 Docker 回执重算各能力包的结果。"""
import hashlib
import json
import re
from pathlib import Path

HERE = Path(__file__).resolve().parent


def read_json(path):
    return json.loads(path.read_text())


def read_lines(path):
    return [json.loads(line) for line in path.read_text().splitlines()]


def totals(rows):
    result = dict(requests=len(rows), input_tokens=0, cached_input_tokens=0, output_tokens=0)
    for row in rows:
        usage = row["usage"]
        if "prompt_tokens" in usage:
            inputs = usage["prompt_tokens"]
            cached = usage["prompt_cache_hit_tokens"]
            output = usage["completion_tokens"]
        else:
            cached = usage["cache_read_input_tokens"]
            inputs = usage["input_tokens"] + cached + usage.get("cache_creation_input_tokens", 0)
            output = usage["output_tokens"]
        result["input_tokens"] += inputs
        result["cached_input_tokens"] += cached
        result["output_tokens"] += output
    return result


def verify():
    protocol = read_json(HERE / "protocol.json")
    evidence = read_json(HERE / "evidence.json")
    requests = read_lines(HERE / "requests.jsonl")
    source = HERE.parent / "06-long-harness-tasks" / "usage-samples.jsonl"
    assert hashlib.sha256(source.read_bytes()).hexdigest() == protocol["source_sha256"]
    groups = {row["file"]: row["requests"] for row in read_lines(source)}
    usage = {}
    model_scenarios = ("super", "browser", "personal", "judge", "evolution")
    assert {call["scenario"] for call in requests} == set(model_scenarios)
    for name in model_scenarios:
        calls = [r for r in requests if r["scenario"] == name]
        assert [r["seq"] for r in calls] == list(range(1, len(calls) + 1))
        assert 0 < len(calls) <= protocol["request_cap_per_model_scenario"]
        assert all(r["model"] == protocol["model"] and r["http"] == 200 for r in calls)
        assert all(r["output_limit"] == 4096 and not r["thinking_overridden"] for r in calls)
        book = evidence["ledger"][name]
        assert len(calls) == book["reserved"] == book["settled"]
        used = {k: sum(r[k] for r in calls) for k in ("input", "cache_read", "output")}
        assert used == book["usage"]
        usage[name] = {"requests": len(calls), "roles": book["roles"], **used}

    s = evidence["super"]
    children = s["children"]
    overlap = min(v["end"] for v in children) - max(v["start"] for v in children)
    parallel = len(children) == 2 and all(v["status"] == "completed" for v in children) and overlap > 0
    spec = s["prefetched"] and s["physical_reads"] == s["model_manifest_calls"] == 1
    super_totals = {name: totals(groups[name]) for name in protocol["super_agent"]["input_files"]}
    audit = s["delivered"] == super_totals
    super_result = dict(passed=parallel and spec and audit and s["upstream_overlap_ms"] > 0,
                        child_overlap_ms=overlap, upstream_overlap_ms=s["upstream_overlap_ms"], totals_correct=audit,
                        speculative_read_reused=spec)

    m = evidence["mcp"]
    initializes = [r["received"] for r in m["wire"] if r["method"] == "initialize" and r["http"] == 200]
    listed = sum(r["method"] == "tools/list" and r.get("http") == 200 for r in m["wire"])
    nonce_ok = lambda r: any(r["nonce"] in block.get("text", "") for block in r["content"])
    resumed = m["recovery"][-1]
    mcp_pass = (nonce_ok(m["first"]) and "error" in m["interrupted"] and
                len(initializes) == 2 and len(set(initializes)) == 2 and listed == 2 and
                any(r.get("http") == 404 for r in m["wire"]) and nonce_ok(resumed) and resumed["nonce"] != m["first"]["nonce"])
    mcp = dict(passed=mcp_pass, successful_initializations=len(initializes), catalog_fetches=listed,
               post_restart_attempts=len(m["recovery"]), in_flight_error=m["interrupted"]["error"])

    b = evidence["browser"]
    ref = b["reference"]
    actions = [s["url"] for s in b["steps"] if s["kind"] == "click" and s["page_changed"]]
    parsed = b["delivered"]
    stock = re.findall(r"\d+", str(parsed["stock"]))
    fields = {"title": parsed["title"] == ref["title"], "price": parsed["price"] == ref["price"],
              "stock": stock == [str(ref["stock"])], "url": parsed["url"] == ref["url"]}
    browser = dict(passed=actions == [ref["category"], ref["url"]] and all(fields.values()) and
                   b["tool_status"] == "done" and not b["cleanup_errors"], actual_clicks=len(actions), fields_correct=fields)

    p = evidence["personal"]
    paused, delivered, final = (p[name] for name in ("suspended", "delivered", "final"))
    only_once = delivered["lines"] == final["lines"] == [final["nonce"]]
    reply_ids = [r["replyToId"] for r in final["replies"]]
    pending = paused["lines"] == [] and paused["replies"][0]["checkpoint"]["toolName"] == "bash"
    no_extra = p["counts"]["after_approval"] == p["counts"]["after_duplicates"]
    delivered_once = (reply_ids == ["expense-1", "approval-1"] and final["replies"] == delivered["replies"] and
                      final["nonce"] in final["replies"][-1]["text"])
    codes_ok = p["http"] == {"first": 204, "repeat-initial": 204, "approve": 500, "redeliver": 204, "duplicate": 204}
    personal = dict(passed=pending and only_once and delivered_once and no_extra and codes_ok, pending_before_restart=pending,
                    writes=len(final["lines"]), final_receipts=reply_ids.count("approval-1"),
                    new_model_requests_on_redelivery=p["counts"]["after_duplicates"] - p["counts"]["after_approval"])

    box = evidence["sandbox"]
    processes = box["commandLines"]
    copies = len(processes) == 4 and sum("python3 -m pytest" in row for row in processes) == 2
    active = len(box["live"]) == 2 and all(row["tick"] >= 2 and row["last"]["code"] == 0 for row in box["live"])
    cancelled = all(row.get("cancelled") is True or row["status"] == "rejected" for row in box["outcomes"])
    sandbox = dict(passed=copies and active and cancelled and not box["existsAfterCancel"] and not box["existsAfterClose"]
                   and box["sourceDigestBefore"] == box["sourceDigestAfter"], elapsed_before_cancel_ms=box["workloadMs"],
                   cleanup_ms=box["settledMs"], completed_workloads=[v["tick"] for v in box["live"]],
                   cancelled_commands=len(box["outcomes"]))

    j = evidence["judge"]
    labels = {"read": "读取", "grep": "读取", "edit": "修改", "parity_receipt": "扩展", "bash": "命令"}
    expected = {}
    for filename, index in protocol["judge"]["cases"]:
        calls = groups[filename + ".json"][index - 1]["toolCalls"]
        expected[filename + "#" + str(index)] = {"label": labels[calls[0]] if calls else "未调用", "tool": calls[0] if calls else None}
    blind = sum(j["decisions"].get(key) == row["label"] for key, row in expected.items())
    correct = sum(j["delivered"].get(key) == row for key, row in expected.items())
    route = j["routes"] == [{"source": "semantic", "profile": "audit"}]
    judge = dict(passed=blind == len(expected) and j["delivered"] == expected and route, cases=len(expected),
                 blind_correct=blind, final_correct=correct, semantic_route_correct=route)

    e = evidence["evolution"]
    dev = protocol["evolution"]["development"]
    held = protocol["evolution"]["held_out"]
    oracle = {
        "judge": expected,
        "super_totals": super_totals,
        "evolution": {name: totals(groups[name]) for name in dev + held},
    }
    oracle_bytes = (json.dumps(oracle, ensure_ascii=False, indent=2) + "\n").encode()
    assert hashlib.sha256(oracle_bytes).hexdigest() == protocol["oracle_sha256"]
    assert not set(dev) & set(held) and set(e["outputs"]) == set(dev + held)
    assert hashlib.sha256(e["candidate"].encode()).hexdigest() == e["selection"]["candidate"]
    assert e["selection"]["time"] < e["first_external_holdout_request_ms"]
    scores = {}
    differences = []
    for group, names in (("development", dev), ("external_holdout", held)):
        scores[group] = {}
        for side in ("baseline", "candidate"):
            exact = matched = 0
            for name in names:
                wanted = totals(groups[name])
                try:
                    result = json.loads(e["outputs"][name][side])
                except ValueError:
                    result = {}
                exact += (result == wanted)
                matched += sum(result.get(k) == v for k, v in wanted.items())
                for key, value in wanted.items():
                    if result.get(key) != value:
                        differences.append(dict(group=group, file=name, side=side, field=key, expected=value, actual=result.get(key)))
            scores[group][side] = dict(files=exact, total_files=len(names), fields=matched, total_fields=4*len(names))
    comparison = scores["external_holdout"]
    selected = e["selection"]["status"] == "accepted" and bool(e["selection"]["selection"]["versionId"])
    paired = all(set(outputs) == {"baseline", "candidate"} for outputs in e["outputs"].values())
    evolution = dict(pipeline_completed=selected and paired, improved_heldout_delivery=comparison["candidate"]["files"] > comparison["baseline"]["files"],
                     selection=e["selection"]["status"], scores=scores, differences=differences)
    return dict(model_requests=len(requests), usage=usage, super_agent=super_result, http_mcp=mcp, browser=browser,
                personal=personal, sandbox=sandbox, judge_router=judge, evolution=evolution)


if __name__ == "__main__":
    print(json.dumps(verify(), ensure_ascii=False, indent=2))
