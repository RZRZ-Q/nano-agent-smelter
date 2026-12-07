import hashlib
import io
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from contextlib import redirect_stderr
from pathlib import Path
from unittest.mock import Mock, patch


BRIDGE = Path(__file__).resolve().parents[1]
REPO = BRIDGE.parents[1]
sys.path.insert(0, str(BRIDGE))

from examples import local_http_judge
from session_log import (
    active_context,
    export_request_trajectories,
    export_trajectories,
    parse_session_log,
    read_artifact,
    read_session_log,
    snapshot,
    summarize_usage,
)


SYSTEM = {"role": "system", "content": "固定指令", "timestamp": 1}
USER = {"role": "user", "content": "任务原文\r\n🙂", "timestamp": 2}
USAGE = {"input": 12, "output": 3, "cacheRead": 5, "cacheWrite": 3}
ZERO_USAGE = dict.fromkeys(USAGE, 0)


def encode(value):
    return json.dumps(value, ensure_ascii=False, separators=(",", ":"), allow_nan=False)


def assistant(text, **fields):
    return {
        "role": "assistant",
        "content": [{"type": "text", "text": text}],
        "stopReason": "stop",
        "timestamp": 5,
        **fields,
    }


def start(run_id="task", kind="task", **fields):
    return {
        "type": "run-start", "runId": run_id, "kind": kind, "timestamp": 1,
        "rootTaskId": "root", **fields,
    }


def message(item, ident, run_id="task", **fields):
    return {"type": "message", "runId": run_id, "id": ident, "message": item, **fields}


def request(index, call_id, role="lead", run_id="task", **fields):
    return {
        "type": "request", "runId": run_id, "index": index, "callId": call_id,
        "configuration": 1, "role": role, "contextHooks": [], "timestamp": 4,
        "messages": [SYSTEM, USER], **fields,
    }


def aux(run_id, call_id, role, **fields):
    return {
        "type": "aux-response", "runId": run_id, "callId": call_id, "role": role,
        "timestamp": 5, **fields,
    }


class BridgeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(prefix="smelter-session-log-")
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.cwd = self.root / "work"
        self.cwd.mkdir()
        home = self.root / "home"
        home.mkdir()
        self.env = {
            "PATH": os.environ.get("PATH", os.defpath),
            "HOME": str(home),
            "GIT_CONFIG_GLOBAL": os.devnull,
            "GIT_CONFIG_SYSTEM": os.devnull,
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_TERMINAL_PROMPT": "0",
            "PYTHONDONTWRITEBYTECODE": "1",
        }

    def session_log_base(self, version=4, **configuration):
        header = {
            "type": "session", "version": version, "sessionId": "fixture",
            "createdAt": "2026-01-01T00:00:00.000Z", "cwd": str(self.cwd),
        }
        config = {
            "type": "configuration", "revision": 1,
            "model": {"provider": "test", "id": "cpu"},
            "systemPrompt": SYSTEM["content"], "sources": [], "tools": [], "plugins": [],
            **configuration,
        }
        if version == 2:
            header["profile"] = "source-report-v1"
            config["sourceReport"] = {"manifestHash": "fixture", "processor": "cpu"}
        return [header, config]

    def write_session_log(self, records):
        path = self.cwd / "session.jsonl"
        path.write_bytes("".join(encode(record) + "\n" for record in records).encode("utf-8"))
        return path

    def run_program(self, args, input_text):
        result = subprocess.run(
            args, cwd=self.cwd, env=self.env, input=input_text, encoding="utf-8",
            capture_output=True, timeout=15,
        )
        self.assertEqual(result.returncode, 0, result.stderr)
        return result.stdout

    def test_utf8_versions_and_v4_blob_restore(self):
        for version in range(1, 5):
            with self.subTest(version=version):
                records = self.session_log_base(version)
                user_record = message(USER, "user")
                req = request(1, "lead")
                if version < 4:
                    user_record.pop("id")
                    for key in ("callId", "role", "timestamp"):
                        req.pop(key)
                if version == 3:
                    records.append({"type": "run-start", "runId": "task", "kind": "task"})
                elif version == 4:
                    records.append(start())
                    req.pop("messages")
                    req["messageHashes"] = []
                    for item in (SYSTEM, USER):
                        digest = hashlib.sha256(encode(item).encode("utf-8")).hexdigest()
                        records.append({
                            "type": "blob", "hash": digest,
                            "kind": "system" if item["role"] == "system" else "message",
                            "payload": item,
                        })
                        req["messageHashes"].append(digest)
                path = self.write_session_log([*records, user_record, req])
                original = path.read_bytes()
                session_log = read_session_log(path)
                self.assertEqual(session_log["version"], version)
                self.assertIs(session_log["isLegacy"], version < 4)
                self.assertEqual(session_log["header"], records[0])
                self.assertEqual(session_log["runs"][0]["requests"], 1)
                self.assertEqual(session_log["records"][-1]["messages"], [SYSTEM, USER])
                if version == 4:
                    self.assertEqual(session_log["records"][-1]["messageHashes"], req["messageHashes"])
                self.assertEqual(snapshot(session_log), [USER])
                self.assertEqual(active_context(session_log), [USER])
                self.assertEqual(path.read_bytes(), original)

    def test_blob_hash_matches_typescript_json_stringify(self):
        payload = (
            r'{"role": "toolResult", "content":[{"type":"text",'
            r'"text":"中文🙂\ud800\udfff\ud801\u2028\u2029/\n"}],'
            r'"timestamp":1,"toolCallId":"t","toolName":"test","isError":false,'
            r'"details":{"b":1000000000000000100,"10":0.0000010,"2":0.00000010,"01":-0,'
            r'"4294967295":1e+21,"4294967294":1e20,"a":4.9406564584124654e-324}}'
        )
        # 摘要由 TypeScript hashPayload(JSON.parse(payload)) 生成。
        digest = "b6fc5843627ea4518ba9a2a0ea49d4348f39472a651e505975aed52d7b9b6a2f"
        header, _ = self.session_log_base()
        blob = f'{{"type":"blob","hash":"{digest}","kind":"message","payload":{payload}}}'
        session_log = parse_session_log(f"{encode(header)}\n{blob}\n")
        self.assertEqual(session_log["records"][1]["payload"]["content"], json.loads(payload)["content"])

    def test_blob_hash_preserves_supported_json_nesting(self):
        arguments = '{"items":' + "[" * 400 + "0" + "]" * 400 + "}"
        payload = (
            '{"role":"assistant","content":[{"type":"toolCall","id":"t","name":"test","arguments":'
            + arguments + '}],"stopReason":"toolUse","timestamp":0}'
        )
        digest = hashlib.sha256(payload.encode("utf-8")).hexdigest()
        header, _ = self.session_log_base()
        blob = f'{{"type":"blob","hash":"{digest}","kind":"message","payload":{payload}}}'
        session_log = parse_session_log(f"{encode(header)}\n{blob}\n")
        self.assertEqual(session_log["records"][1]["hash"], digest)

    def test_blob_rejects_forgery_or_redefinition_at_blob_line(self):
        digest = hashlib.sha256(encode(SYSTEM).encode("utf-8")).hexdigest()
        valid = {"type": "blob", "hash": digest, "kind": "system", "payload": SYSTEM}
        forged = {**valid, "payload": {**SYSTEM, "content": "伪造指令"}}
        req = request(1, "lead", messageHashes=[digest])
        del req["messages"]
        prefix = [*self.session_log_base(), start(), message(USER, "user")]
        for blobs, error in (
            ([forged], "不匹配载荷"),
            ([valid, forged], "不匹配载荷"),
            ([valid, valid], "重复"),
        ):
            path = self.write_session_log([*prefix, *blobs, req])
            line = len(prefix) + len(blobs)
            with self.subTest(line=line, error=error), self.assertRaisesRegex(
                ValueError, rf"session\.jsonl:{line}: blob\.hash {error}"
            ):
                read_session_log(path)

    def test_utf8_decode_is_strict(self):
        path = self.cwd / "invalid.jsonl"
        path.write_bytes(b"\xff\n")
        with self.assertRaises(ValueError):
            read_session_log(path)
        header, _ = self.session_log_base()
        with self.assertRaisesRegex(ValueError, r"<memory>:1: .*UTF-8"):
            parse_session_log(encode(header).replace("fixture", "\ud83d\ude42") + "\n")

    def test_v4_message_and_tool_call_ids_are_unique(self):
        call = {"type": "toolCall", "id": "t", "name": "test", "arguments": {}}
        prefix = [*self.session_log_base(), start(), message(USER, "user")]
        for record, error in (
            (message(assistant(""), ""), r"message\.id"),
            (message(assistant(""), "user"), r"message\.id"),
            (message(assistant("", content=[call, call], stopReason="toolUse"), "batch"), r"toolCall\.id"),
        ):
            with self.subTest(record=record), self.assertRaisesRegex(ValueError, rf"session\.jsonl:5: .*{error}"):
                read_session_log(self.write_session_log([*prefix, record]))

    def test_v4_tools_must_settle_the_matching_batch_after_approval(self):
        args = {"values": [{"flag": True, "number": 1, "negativeZero": -0.0}]}
        call = {"type": "toolCall", "id": "t", "name": "test", "arguments": args}
        batch = message(assistant("", content=[call], stopReason="toolUse"), "batch")
        result = {"role": "toolResult", "toolCallId": "t", "toolName": "test",
                  "content": [], "isError": False, "timestamp": 6}
        tool_result = message(result, "tool")
        checkpoint = {"id": "approval", "runId": "task", "callId": "t", "toolName": "test",
                      "args": args, "batchIndex": 0, "policyHash": "fixture", "reason": "审批", "createdAt": 5}
        suspend = {"type": "checkpoint", "action": "suspended", "checkpoint": checkpoint}
        approve = {**suspend, "action": "approved", "decidedAt": 6}
        end = {"type": "run-end", "result": {"runId": "task", "status": "suspended",
                                              "modelRequests": 1, "checkpoint": checkpoint}}
        prefix = [*self.session_log_base(), start(), message(USER, "user"), request(1, "lead")]
        bool_args = {**checkpoint, "args": {"values": [{"flag": 1, "number": True, "negativeZero": -0.0}]}}
        zero_args = {**checkpoint, "args": {"values": [{"flag": True, "number": 1, "negativeZero": 0}]}}
        for records, error in (
            ([tool_result], "toolResult 必须匹配"),
            ([batch, start("other"), message(result, "tool", "other")], "toolResult 必须匹配"),
            ([batch, message({**result, "toolCallId": "unknown"}, "tool")], "toolResult 必须匹配"),
            ([batch, message({**result, "toolName": "different"}, "tool")], "toolResult 必须匹配"),
            ([batch, tool_result, message(result, "again")], "toolResult 必须匹配"),
            ([batch, suspend, end, tool_result], "toolResult 必须匹配"),
            ([batch, {**suspend, "checkpoint": bool_args}], "checkpoint 必须唯一且匹配"),
            ([batch, {**suspend, "checkpoint": zero_args}], "checkpoint 必须唯一且匹配"),
            ([batch, {**suspend, "checkpoint": {**checkpoint, "batchIndex": False}}], "checkpoint 结构无效"),
            ([batch, suspend, {**end, "result": {**end["result"], "checkpoint": bool_args}}],
             "run-end 的 checkpoint 与挂起状态不匹配"),
            ([batch, suspend, end, {**approve, "checkpoint": bool_args}], "checkpoint 决议必须匹配"),
            ([batch, suspend, end, approve, approve], "checkpoint 决议必须匹配"),
            ([batch, suspend, end, approve, tool_result, {**batch, "id": "next-batch"}, suspend],
             "checkpoint 必须唯一且匹配"),
            ([batch, request(2, "next")], "发出模型请求前必须补齐"),
            ([batch, message(assistant(""), "early")], "追加对话消息前必须补齐"),
        ):
            with self.subTest(records=records), self.assertRaisesRegex(ValueError, error):
                read_session_log(self.write_session_log([*prefix, *records]))
        suspended = [*prefix, batch, suspend, end]
        self.assertEqual(read_session_log(self.write_session_log(suspended))["runs"][0]["status"], "suspended")
        equivalent = {**checkpoint, "args": {"values": [{"number": 1.0, "negativeZero": -0.0, "flag": True}]}}
        resumed = read_session_log(self.write_session_log([
            *suspended, {**approve, "checkpoint": equivalent}, tool_result, request(2, "next"),
        ]))
        self.assertEqual(resumed["runs"][0]["requests"], 2)

    def test_v4_supplements_stop_at_suspended_run_end_and_resume_after_decision(self):
        call = {"type": "toolCall", "id": "t", "name": "test", "arguments": {}}
        checkpoint = {"id": "approval", "runId": "task", "callId": "t", "toolName": "test",
                      "args": {}, "batchIndex": 0, "policyHash": "fixture", "reason": "审批", "createdAt": 5}
        suspend = {"type": "checkpoint", "action": "suspended", "checkpoint": checkpoint}
        end = {"type": "run-end", "result": {"runId": "task", "status": "suspended",
                                              "modelRequests": 1, "checkpoint": checkpoint}}
        supplement = {"type": "supplement", "runId": "task", "id": "during", "text": "已接收的补充", "timestamp": 6}
        prefix = [*self.session_log_base(), start(), message(USER, "user"), request(1, "lead"),
                  message(assistant("", content=[call], stopReason="toolUse"), "batch")]
        for records in (
            [*prefix, supplement, suspend, end],
            [*prefix, suspend, supplement, end],
            [*prefix, suspend, end, {**suspend, "action": "approved"}, supplement],
        ):
            self.assertIn(supplement, read_session_log(self.write_session_log(records))["records"])
        with self.assertRaisesRegex(ValueError, "supplement 的 run"):
            read_session_log(self.write_session_log([*prefix, suspend, end, supplement]))

    def test_v4_supplements_are_consumed_in_receipt_order_with_matched_text(self):
        first = {"role": "user", "content": "第一条", "timestamp": 3}
        second = {"role": "user", "content": "第二条", "timestamp": 4}
        prefix = [
            *self.session_log_base(), start(), message(USER, "user"),
            *({"type": "supplement", "runId": "task", "id": ident, "text": item["content"],
               "timestamp": item["timestamp"]} for ident, item in (("s1", first), ("s2", second))),
        ]
        mat_first = message(first, "first", supplementId="s1")
        mat_second = message(second, "second", supplementId="s2")
        consume = request(1, "next", supplementIds=["s1", "s2"], messages=[SYSTEM, USER, first, second])
        for records, error in (
            ([message(first, "first", supplementId="unknown")], r"message\.supplementId"),
            ([message(second, "first", supplementId="s1")], r"message\.supplementId"),
            ([mat_first, {**mat_first, "id": "duplicate"}], r"message\.supplementId"),
            ([mat_first, consume], r"request\.supplementIds"),
            ([mat_first, mat_second, {**consume, "supplementIds": ["s2", "s1"]}], r"request\.supplementIds"),
            ([mat_first, mat_second, {**consume, "role": "compact"}], r"request.*supplementIds"),
            ([mat_first, mat_second, {**consume, "messages": [SYSTEM, USER, second, first]}], r"request\.messages"),
            ([mat_first, mat_second, consume, request(2, "again", supplementIds=["s1"])], r"request\.supplementIds"),
        ):
            with self.subTest(records=records), self.assertRaisesRegex(ValueError, error):
                read_session_log(self.write_session_log([*prefix, *records]))
        accepted = read_session_log(self.write_session_log([*prefix, mat_first, mat_second, consume]))
        self.assertEqual(accepted["runs"][0]["requests"], 1)
        numeric = {**first, "timestamp": 1}
        bool_timestamp = request(1, "bool-time", supplementIds=["s1"],
                                 messages=[SYSTEM, USER, {**numeric, "timestamp": True}])
        with self.assertRaisesRegex(ValueError, r"request\.messages"):
            read_session_log(self.write_session_log([
                *prefix, {**mat_first, "message": numeric}, bool_timestamp,
            ]))

    def test_compaction_projects_context_without_changing_snapshot(self):
        supplement = {"role": "user", "content": "保留补充", "timestamp": 3}
        old = assistant("将被摘要的回复")
        recent = assistant("保留近期回复")
        summary = "\u0085合并后的历史\u001c"
        response_summary = f"\ufeff\u2028\u2007{summary}\u2029\u3000\ufeff"
        records = [
            *self.session_log_base(), start(), message(USER, "user"),
            {"type": "supplement", "id": "s1", "runId": "task", "text": supplement["content"], "timestamp": 3},
            message(supplement, "supplement", supplementId="s1"),
            request(1, "first", messages=[SYSTEM, USER, supplement], supplementIds=["s1"]),
            message(old, "old"),
            request(2, "second", messages=[SYSTEM, USER, supplement, old]), message(recent, "recent"),
            request(3, "compact", "compact"),
            aux("task", "compact", "compact", response=assistant(response_summary)),
            {
                "type": "compaction", "runId": "task", "callId": "compact",
                "fromMessage": 0, "firstRetainedMessage": 3, "preservedUserMessage": 0,
                "preservedUserMessages": [1], "summary": summary, "reason": "auto",
                "timestamp": 7, "tokensBefore": 130, "tokensAfter": 31,
            },
        ]
        session_log = read_session_log(self.write_session_log(records))
        raw = [USER, supplement, old, recent]
        self.assertEqual(snapshot(session_log), raw)
        active = active_context(session_log)
        self.assertEqual(active[0]["role"], "user")
        self.assertEqual(active[0]["timestamp"], 7)
        self.assertTrue(active[0]["content"].endswith("\n" + summary))
        self.assertEqual(active[1:], [USER, supplement, recent])
        self.assertEqual(snapshot(session_log), raw)
        for response_text, invalid_summary in ((response_summary, "无对应响应的摘要"), ("\ufeff", "\ufeff")):
            invalid = [
                *records[:-2], aux("task", "compact", "compact", response=assistant(response_text)),
                {**records[-1], "summary": invalid_summary},
            ]
            with self.subTest(summary=invalid_summary):
                self.assertEqual(active_context(read_session_log(self.write_session_log(invalid))), raw)

    def test_artifact_allowed_root(self):
        artifacts = self.cwd / ".artifacts"
        artifacts.mkdir()
        path = artifacts / "说明.txt"
        path.write_bytes("证据\r\n".encode("utf-8"))
        binary = artifacts / "binary"
        binary.write_bytes(b"\xff\x00")
        outside = self.root / "outside" / ".artifacts" / "outside.txt"
        outside.parent.mkdir(parents=True)
        outside.write_text("outside", encoding="utf-8")
        (artifacts / "escape").symlink_to(outside)
        (artifacts / "escape-dir").symlink_to(outside.parent, target_is_directory=True)

        self.assertEqual(read_artifact({"ref": ".artifacts/说明.txt"}, self.cwd), "证据\r\n")
        self.assertEqual(read_artifact(str(path), self.cwd), "证据\r\n")
        self.assertEqual(read_artifact(path, self.cwd, as_bytes=True), "证据\r\n".encode("utf-8"))
        self.assertEqual(read_artifact(".artifacts/binary", self.cwd), b"\xff\x00")
        for ref in ("../outside/.artifacts/outside.txt", ".artifacts/说明.txt\0", str(outside),
                    ".artifacts/escape", ".artifacts/escape-dir/outside.txt"):
            with self.subTest(ref=ref), self.assertRaises(ValueError):
                read_artifact(ref, self.cwd)

        mcp_root = self.cwd / "artifacts" / "session-hash"
        mcp_root.mkdir(parents=True)
        mcp_artifact = mcp_root / "结果.txt"
        mcp_artifact.write_text("MCP 工件", encoding="utf-8")
        (mcp_root / "escape").symlink_to(path)
        self.assertEqual(read_artifact(mcp_artifact.name, mcp_root), "MCP 工件")
        self.assertEqual(read_artifact(mcp_artifact, mcp_root), "MCP 工件")
        for ref, root in (("escape", mcp_root), (path, mcp_root), (".", mcp_root),
                          (mcp_artifact.name, str(mcp_root) + "\0")):
            with self.subTest(ref=ref, root=root), self.assertRaises(ValueError):
                read_artifact(ref, root)

    def test_trajectory_export_preserves_tool_roundtrip_and_aux_option(self):
        args = {"query": "雪"}
        call = {"type": "toolCall", "id": "lookup-1", "name": "lookup", "arguments": args}
        thinking = [{"type": "thinking", "thinking": "推理", "signature": "signed"},
                    {"type": "thinking", "thinking": "", "redactedData": "opaque"}]
        first = assistant("", content=[*thinking, call], stopReason="toolUse", usage=USAGE,
                          metering={"tokens": "reported", "cost": "explicit-zero"})
        tool = {
            "role": "toolResult", "toolCallId": call["id"], "toolName": call["name"],
            "content": [{"type": "text", "text": "结果"}], "isError": False, "timestamp": 6,
        }
        done = {"runId": "task", "status": "completed", "modelRequests": 3}
        records = [
            *self.session_log_base(), start(), message(USER, "user"),
            request(1, "lead-1"), message(first, "assistant-1"), message(tool, "tool"),
            request(2, "router", "router", messages=[SYSTEM, USER, first, tool]),
            aux("task", "router", "router", response=assistant("路由内部判断")),
            request(3, "lead-2", messages=[SYSTEM, USER, first, tool]),
            message(assistant("已完成"), "assistant-2"), {"type": "run-end", "result": done},
            start("child", "subagent", parentRunId="task"), message(USER, "child-user", "child"),
        ]
        session_log = read_session_log(self.write_session_log(records))
        self.assertEqual(snapshot(session_log)[1]["content"], [*thinking, call])
        trajectory, child = export_trajectories(session_log)
        self.assertEqual(trajectory["session_id"], "fixture")
        self.assertEqual(trajectory["run_id"], "task")
        self.assertEqual(trajectory["status"], "completed")
        self.assertEqual(trajectory["outcome"], done)
        self.assertAlmostEqual(trajectory["kv_cache_hit_ratio"], 5 / 20)
        self.assertEqual(trajectory["usage"]["roles"]["lead"]["tokens"], USAGE)
        self.assertEqual(trajectory["usage"]["roles"]["router"]["requests"], 0)
        self.assertEqual(trajectory["usage"]["totals"], {
            "input": 12, "output": 3, "cache_read": 5, "cache_write": 3, "total": 23,
        })
        messages = trajectory["messages"]
        self.assertEqual([item["role"] for item in messages], ["system", "user", "assistant", "tool", "assistant"])
        self.assertEqual(messages[0]["content"], SYSTEM["content"])
        self.assertEqual(messages[1]["content"], USER["content"])
        formatted_call, = messages[2]["tool_calls"]
        self.assertEqual(formatted_call["type"], "function")
        self.assertEqual(formatted_call["id"], call["id"])
        self.assertEqual(formatted_call["function"]["name"], call["name"])
        self.assertEqual(json.loads(formatted_call["function"]["arguments"]), args)
        self.assertEqual(trajectory["tool_calls"], [formatted_call])
        self.assertEqual(messages[3]["tool_call_id"], call["id"])
        self.assertEqual(messages[3]["content"], "结果")
        self.assertEqual(messages[4]["content"], "已完成")
        self.assertEqual(child["run_id"], "child")
        self.assertEqual(child["status"], "open")
        self.assertIsNone(child["outcome"])
        self.assertIsNone(child["kv_cache_hit_ratio"])
        expanded = export_trajectories(session_log, include_aux=True)
        self.assertEqual([item["run_id"] for item in expanded], ["task", "child"])
        trace, = expanded[0]["auxiliary"]
        self.assertEqual(trace["role"], "router")
        self.assertEqual(trace["call_id"], "router")
        self.assertEqual(trace["messages"][-1], {"role": "assistant", "content": "路由内部判断"})
        self.assertEqual(expanded[0]["usage"]["roles"]["router"]["requests"], 1)

    def test_cache_ratio_excludes_unreported_counts_and_preserves_explicit_zero(self):
        base = [*self.session_log_base(), start(), message(USER, "user"), request(1, "lead-1")]
        for cache, cache_write, expected in (
            (None, 0, None),
            ("unknown", 0, None),
            ("reported", 0, 0),
            (None, 10, 0),
        ):
            with self.subTest(cache=cache, cache_write=cache_write):
                metering = {"tokens": "reported", "cost": "unknown"}
                if cache is not None:
                    metering["cache"] = cache
                reply = assistant("完成", usage={**ZERO_USAGE, "input": 20, "cacheWrite": cache_write}, metering=metering)
                records = [*base, message(reply, "answer")]
                trajectory = export_trajectories(read_session_log(self.write_session_log(records)))[0]
                self.assertEqual(trajectory["kv_cache_hit_ratio"], expected)
                self.assertEqual(trajectory["usage"]["totals"]["input"], 20)

    def test_trajectory_cli(self):
        path = self.write_session_log([*self.session_log_base(), start(), message(USER, "user")])
        expected = export_trajectories(read_session_log(path))
        self.assertEqual(len(expected), 1)
        output = self.run_program([sys.executable, str(BRIDGE / "session_log.py"), str(path), "--trajectories"], "")
        self.assertEqual(json.loads(output), expected)

    def test_trajectory_budget_matches_auxiliary_filter(self):
        key = {"rootTaskId": "root", "sessionId": "fixture", "runId": "task", "modelKey": "test:cpu"}
        for version, roles in ((3, ("lead", "compact")), (4, ("lead", "judge", "subagent"))):
            with self.subTest(version=version):
                records = [*self.session_log_base(version), start(), message(USER, "user")]
                for index, role in enumerate(roles, 1):
                    req = request(index, role, role)
                    if version == 3:
                        ref = {"request": {"runId": "task", "index": index}}
                        if role == "compact":
                            req["purpose"] = role
                        response = {"type": "compact-response", "response": assistant("摘要"), **ref}
                    else:
                        ref = {"key": {**key, "role": role, "callId": role}}
                        response = aux("task", role, role, response=assistant("辅助回复"))
                    records.extend([
                        req,
                        {"type": "budget-reservation", "inputTokens": 20, "outputTokens": 16,
                         "usd": 0.25, "timestamp": 4, **ref},
                        message(assistant("主回复"), "answer") if role == "lead" else response,
                        {"type": "budget-settlement", "usage": USAGE, "usd": 0.25, "timestamp": 5, **ref},
                    ])
                if version == 4:
                    records.append({
                        "type": "budget-reservation", "key": {**key, "role": "judge", "callId": "nested"},
                        "inputTokens": 20, "outputTokens": 16, "usd": 0.5, "timestamp": 6,
                    })
                session_log = read_session_log(self.write_session_log(records))
                (reduced,) = export_trajectories(session_log)
                (expanded,) = export_trajectories(session_log, include_aux=True)
                for role in roles[1:]:
                    self.assertEqual(reduced["usage"]["roles"][role]["requests"], 0)
                    self.assertEqual(expanded["usage"]["roles"][role]["requests"], 1)
                budget = reduced["usage"]["budget"]
                self.assertEqual((budget["requests"], budget["settledUsd"], budget["reservedUsd"]), (1, 0.25, 0))
                self.assertIs(budget["frozen"], False)
                budget = expanded["usage"]["budget"]
                reserved = 0.5 if version == 4 else 0
                self.assertEqual(budget["requests"], len(roles) + (version == 4))
                self.assertEqual(budget["settledUsd"], 0.25 * len(roles))
                self.assertEqual(budget["reservedUsd"], reserved)

    def test_forked_trajectory_preserves_inherited_budget_and_excludes_subagent_session(self):
        policy = {
            "maxRequests": 4, "maxUsd": 0.3, "maxOutputTokens": 16,
            "ratesByModel": {"test:cpu": {"input": 1, "output": 1, "cacheRead": 1, "cacheWrite": 1}},
            "rateSource": "fixture", "verifiedAt": "2026-01-01",
        }
        _, config = self.session_log_base(budgetPolicy=policy)
        grand_header = {
            "type": "session", "version": 4, "sessionId": "fork-child",
            "parentSessionId": "parent-sess", "forkAtCursor": 9,
            "createdAt": "2026-01-01T00:00:00Z", "cwd": str(self.cwd),
        }
        key1 = {"rootTaskId": "root-1", "sessionId": "grand-sess", "runId": "run-1", "callId": "c1", "role": "lead", "modelKey": "test:cpu"}
        key2 = {"rootTaskId": "root-2", "sessionId": "parent-sess", "runId": "run-2", "callId": "c2", "role": "lead", "modelKey": "test:cpu"}
        sub_key = {"rootTaskId": "root-1", "sessionId": "subagent-sess", "runId": "run-1", "callId": "sub-1", "role": "subagent", "modelKey": "test:cpu"}
        key3 = {"rootTaskId": "root-3", "sessionId": "fork-child", "runId": "run-3", "callId": "c3", "role": "lead", "modelKey": "test:cpu"}
        records = [
            grand_header, config,
            start("run-1", rootTaskId="root-1"), message(USER, "u1", "run-1"), request(1, "c1", "lead", "run-1"),
            {"type": "budget-reservation", "key": key1, "inputTokens": 20, "outputTokens": 16, "usd": 0.1, "timestamp": 4},
            {"type": "budget-reservation", "key": sub_key, "inputTokens": 20, "outputTokens": 16, "usd": 0.05, "timestamp": 4},
            {"type": "budget-settlement", "key": sub_key, "usage": USAGE, "usd": 0.05, "timestamp": 4},
            message(assistant("a1"), "m1", "run-1"),
            {"type": "budget-settlement", "key": key1, "usage": USAGE, "usd": 0.1, "timestamp": 5},
            {"type": "run-end", "result": {"runId": "run-1", "status": "completed", "modelRequests": 1}},
            start("run-2", rootTaskId="root-2"), message(USER, "u2", "run-2"), request(1, "c2", "lead", "run-2"),
            {"type": "budget-reservation", "key": key2, "inputTokens": 20, "outputTokens": 16, "usd": 0.1, "timestamp": 6},
            message(assistant("a2"), "m2", "run-2"),
            {"type": "budget-settlement", "key": key2, "usage": USAGE, "usd": 0.1, "timestamp": 7},
            {"type": "run-end", "result": {"runId": "run-2", "status": "completed", "modelRequests": 1}},
            start("run-3", rootTaskId="root-3"), message(USER, "u3", "run-3"), request(1, "c3", "lead", "run-3"),
            {"type": "budget-reservation", "key": key3, "inputTokens": 20, "outputTokens": 16, "usd": 0.2, "timestamp": 8},
            message(assistant("a3"), "m3", "run-3"),
            {"type": "budget-settlement", "key": key3, "usage": USAGE, "usd": 0.2, "timestamp": 9},
            {"type": "run-end", "result": {"runId": "run-3", "status": "completed", "modelRequests": 1}},
        ]
        session_log = read_session_log(self.write_session_log(records))
        t1, t2, t3 = export_trajectories(session_log)
        self.assertEqual((t1["usage"]["budget"]["requests"], t1["usage"]["budget"]["settledUsd"]), (1, 0.1))
        self.assertEqual((t2["usage"]["budget"]["requests"], t2["usage"]["budget"]["settledUsd"]), (1, 0.1))
        self.assertEqual((t3["usage"]["budget"]["requests"], t3["usage"]["budget"]["settledUsd"]), (1, 0.2))

    def test_decimal_budget_exact_cap_and_multi_root_golden_match(self):
        policy = {
            "maxRequests": 2, "maxUsd": 0.3, "maxOutputTokens": 16,
            "ratesByModel": {"test:cpu": {"input": 1, "output": 1, "cacheRead": 1, "cacheWrite": 1}},
            "rateSource": "fixture", "verifiedAt": "2026-01-01",
        }
        k1 = {"rootTaskId": "root-1", "sessionId": "fixture", "runId": "r1", "callId": "c1", "role": "lead", "modelKey": "test:cpu"}
        k2 = {"rootTaskId": "root-1", "sessionId": "fixture", "runId": "r1", "callId": "c2", "role": "lead", "modelKey": "test:cpu"}
        k3 = {"rootTaskId": "root-2", "sessionId": "fixture", "runId": "r2", "callId": "c3", "role": "lead", "modelKey": "test:cpu"}
        records = [
            *self.session_log_base(budgetPolicy=policy),
            start("r1", rootTaskId="root-1"), message(USER, "u1", "r1"),
            request(1, "c1", "lead", "r1"),
            {"type": "budget-reservation", "key": k1, "inputTokens": 20, "outputTokens": 16, "usd": 0.1, "timestamp": 4},
            message(assistant("a1"), "m1", "r1"),
            {"type": "budget-settlement", "key": k1, "usage": USAGE, "usd": 0.1, "timestamp": 5},
            request(2, "c2", "lead", "r1"),
            {"type": "budget-reservation", "key": k2, "inputTokens": 20, "outputTokens": 16, "usd": 0.2, "timestamp": 6},
            message(assistant("a2"), "m2", "r1"),
            {"type": "budget-settlement", "key": k2, "usage": USAGE, "usd": 0.2, "timestamp": 7},
            {"type": "run-end", "result": {"runId": "r1", "status": "completed", "modelRequests": 2}},
            start("r2", rootTaskId="root-2"), message(USER, "u2", "r2"),
            request(1, "c3", "lead", "r2"),
            {"type": "budget-reservation", "key": k3, "inputTokens": 20, "outputTokens": 16, "usd": 0.1, "timestamp": 8},
            message(assistant("a3"), "m3", "r2"),
            {"type": "budget-settlement", "key": k3, "usage": USAGE, "usd": 0.1, "timestamp": 9},
            {"type": "run-end", "result": {"runId": "r2", "status": "completed", "modelRequests": 1}},
        ]
        path = self.write_session_log(records)
        summary = summarize_usage(read_session_log(path))
        self.assertEqual(summary["budget"]["roots"]["root-1"]["occupiedUsd"], 0.3)
        self.assertIs(summary["budget"]["roots"]["root-1"]["overrun"], False)
        self.assertIs(summary["budget"]["overrun"], False)
        self.assertEqual(summary["budget"]["roots"]["root-2"]["requests"], 1)
        node = shutil.which("node", path=self.env["PATH"])
        self.run_program([
            node, "--input-type=module", "-e", """
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { summarizeUsage } = await import(process.argv[1]);
const { parseSessionLogV4 } = await import(process.argv[2]);
const sessionLog = parseSessionLogV4(readFileSync(process.argv[3], "utf8"), process.argv[3]);
assert.deepStrictEqual(JSON.parse(readFileSync(0, "utf8")), summarizeUsage(sessionLog));
""",
            (REPO / "packages/models/dist/usage.js").as_uri(),
            (REPO / "packages/core/dist/session-log.js").as_uri(),
            str(path),
        ], encode(summary))

    def test_usage_golden_matches_typescript_on_same_session_log(self):
        model_usage = REPO / "packages/models/dist/usage.js"
        core_session_log = REPO / "packages/core/dist/session-log.js"
        for compiled in (model_usage, core_session_log):
            self.assertTrue(compiled.is_file(), f"缺少 {compiled.relative_to(REPO)}，请先运行 npm run build。")
        node = shutil.which("node", path=self.env["PATH"])
        self.assertIsNotNone(node, "计量对照测试需要 PATH 中的 Node.js。")
        policy = {
            "maxRequests": 8, "maxUsd": 1, "maxOutputTokens": 16,
            "ratesByModel": {"test:cpu": {"input": 1, "output": 1, "cacheRead": 1, "cacheWrite": 1}},
            "rateSource": "fixture", "verifiedAt": "2026-01-01",
        }
        key = {
            "rootTaskId": "root", "sessionId": "fixture", "runId": "task",
            "callId": "lead", "role": "lead", "modelKey": "test:cpu",
        }
        records = [
            *self.session_log_base(budgetPolicy=policy), start(), message(USER, "user"),
            request(1, "lead"),
            {
                "type": "budget-reservation", "key": key, "timestamp": 4,
                "inputTokens": 20, "outputTokens": 16, "usd": 0.5,
            },
            request(2, "vision", "vision"),
            aux("task", "vision", "vision", response=assistant(
                "图像", usage=USAGE, metering={"tokens": "unknown", "cost": "catalog-estimate", "totalCost": 0.125},
            )),
            message(assistant(
                "主回复", usage=USAGE, metering={"tokens": "reported", "cost": "api-reported", "totalCost": 0.25},
            ), "main"),
            {"type": "budget-settlement", "key": key, "timestamp": 5, "usage": USAGE, "usd": 0.25, "apiUsd": 0.25},
            request(3, "router", "router"),
            aux("task", "router", "router", response=assistant(
                "路由", usage=ZERO_USAGE, metering={"tokens": "reported", "cost": "explicit-zero"},
            )),
            request(4, "judge", "judge"),
            aux("task", "judge", "judge", response=assistant(
                "判别", usage=USAGE, metering={"tokens": "reported", "cost": "unknown", "totalCost": 0},
            )),
            request(5, "evolution", "evolution"),
            aux("task", "evolution", "evolution", response=assistant("演化", usage=USAGE)),
            request(6, "failed-judge", "judge"),
            aux("task", "failed-judge", "judge", error="transport_failed"),
            request(7, "unfinished", "lead"),
            {
                "type": "budget-reservation", "key": {**key, "callId": "unfinished"},
                "inputTokens": 20, "outputTokens": 16, "usd": 0.125, "timestamp": 8,
            },
            start("child", "subagent", parentRunId="task"),
            request(1, "child", "subagent", "child"),
            message(assistant("子任务", usage=ZERO_USAGE), "child-result", "child"),
            start("compact-run", "manual-compact"),
            request(1, "compact", "compact", "compact-run"),
            aux("compact-run", "compact", "compact", response=assistant(
                "压缩", usage=USAGE, metering={"tokens": "reported", "cost": "catalog-estimate", "totalCost": 0.0625},
            )),
        ]
        path = self.write_session_log(records)
        summary = summarize_usage(read_session_log(path))
        self.run_program([
            node, "--input-type=module", "-e", """
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
const { summarizeUsage } = await import(process.argv[1]);
const { parseSessionLogV4 } = await import(process.argv[2]);
const sessionLog = parseSessionLogV4(readFileSync(process.argv[3], "utf8"), process.argv[3]);
assert.deepStrictEqual(JSON.parse(readFileSync(0, "utf8")), summarizeUsage(sessionLog));
""",
            model_usage.as_uri(), core_session_log.as_uri(), str(path),
        ], encode(summary))

        roles = summary["roles"]
        self.assertEqual(set(roles), {"lead", "subagent", "compact", "vision", "router", "judge", "evolution"})
        self.assertTrue(all(role["requests"] >= 1 and role["responses"] == 1 for role in roles.values()))
        self.assertEqual(roles["lead"]["apiUsd"], 0.25)
        self.assertEqual(roles["lead"]["unansweredRequests"], 1)
        self.assertEqual(roles["judge"]["unansweredRequests"], 1)
        self.assertEqual(roles["judge"]["unknownCost"], 2)
        self.assertEqual(roles["vision"]["catalogUsd"], 0.125)
        self.assertEqual(roles["vision"]["unknownUsage"], 1)
        self.assertEqual(roles["router"]["explicitZeroCalls"], 1)
        self.assertIsNone(roles["router"]["apiUsd"])
        self.assertEqual(summary["budget"]["occupiedUsd"], 0.375)
        self.assertEqual(summary["budget"]["unsettledTerminal"], 1)
        self.assertIs(summary["budget"]["frozen"], True)

    def test_export_request_trajectories_preserves_tools_tail_and_optional_aux(self):
        tools = [{"name": "read", "description": "读文件", "parameters": {"type": "object"}}]
        sys_msg = {"role": "system", "content": "固定前缀", "toolsAdded": tools, "timestamp": 0}
        tail_obs = [{"id": "request-budget", "owner": "loop", "source": "request-budget", "text": "剩余 3 次", "createdAt": 1}]
        tail_msg = {"role": "user", "content": f"[尾部观察]\n{encode(tail_obs)}", "timestamp": 0}
        records = [
            *self.session_log_base(tools=tools),
            start(),
            message(USER, "m-u1"),
            request(1, "lead-1", contextHooks=["loop"], tailObservations=tail_obs, messages=[sys_msg, USER, tail_msg]),
            message(assistant(
                "已读取", usage=USAGE,
                metering={"tokens": "reported", "cache": "reported", "cost": "explicit-zero"},
            ), "m-a1"),
            request(2, "judge-1", "judge", messages=[sys_msg, USER]),
            aux("task", "judge-1", "judge", response=assistant("ok", usage=ZERO_USAGE)),
            {"type": "run-end", "result": {"runId": "task", "status": "completed", "modelRequests": 2}, "timestamp": 6},
        ]
        path = self.write_session_log(records)
        parsed = read_session_log(path)
        primary_steps = export_request_trajectories(parsed)
        self.assertEqual(len(primary_steps), 1)
        step = primary_steps[0]
        self.assertEqual(step["call_id"], "lead-1")
        self.assertEqual(step["tools"], tools)
        self.assertEqual(step["tail_observations"], tail_obs)
        self.assertEqual(len(step["messages"]), 3)
        self.assertEqual(step["response"]["content"], "已读取")
        self.assertIs(step["has_rollout_token_ids"], False)
        self.assertIsNone(step["rollout"])
        self.assertEqual(step["outcome"]["status"], "completed")

        all_steps = export_request_trajectories(parsed, include_aux=True)
        self.assertEqual([s["role"] for s in all_steps], ["lead", "judge"])
        self.assertEqual(all_steps[1]["response"]["content"], "ok")

        cli_out = json.loads(self.run_program([sys.executable, str(BRIDGE / "session_log.py"), str(path), "--request-trajectories"], ""))
        self.assertEqual(cli_out, primary_steps)

    def test_mcp_stdio_handshake_and_tool_calls(self):
        requests = [
            {"method": "initialize", "id": 1, "params": {
                "protocolVersion": "2025-03-26", "capabilities": {},
                "clientInfo": {"name": "test", "version": "1.0.0"},
            }},
            {"method": "notifications/initialized"},
            {"method": "ping", "id": "ping"},
            {"method": "tools/list", "id": 2},
            {"method": "tools/call", "id": "stats", "params": {
                "name": "stats_summary", "arguments": {"values": [1, 6, 2, 3]},
            }},
            {"method": "tools/call", "id": "expr", "params": {
                "name": "eval_expression", "arguments": {"expression": "-(2 + 3) ** 2 / 5"},
            }},
            {"method": "tools/call", "id": "invalid", "params": {
                "name": "eval_expression", "arguments": {"expression": "abs(1)"},
            }},
            {"method": "tools/call", "id": "unknown", "params": {"name": "unknown"}},
        ]
        stdout = self.run_program(
            [sys.executable, str(BRIDGE / "examples/mcp_server_template.py")],
            "".join(encode({"jsonrpc": "2.0", **request}) + "\n" for request in requests),
        )
        replies = [json.loads(line) for line in stdout.splitlines()]
        self.assertEqual([reply["id"] for reply in replies], [1, "ping", 2, "stats", "expr", "invalid", "unknown"])
        self.assertTrue(all(reply["jsonrpc"] == "2.0" for reply in replies))
        hello, ping, catalog, stats, calc, bad = [reply["result"] for reply in replies[:-1]]
        self.assertEqual(hello["protocolVersion"], "2025-03-26")
        self.assertIn("tools", hello["capabilities"])
        self.assertEqual(ping, {})
        self.assertEqual({tool["name"] for tool in catalog["tools"]}, {"stats_summary", "eval_expression"})
        self.assertTrue(all(tool["annotations"]["readOnlyHint"] for tool in catalog["tools"]))
        self.assertEqual(stats["structuredContent"], {
            "count": 4, "sum": 12, "min": 1, "max": 6, "mean": 3, "median": 2.5,
        })
        self.assertEqual(calc["structuredContent"], {"result": -5})
        for result in (stats, calc):
            self.assertEqual(json.loads(result["content"][0]["text"]), result["structuredContent"])
        self.assertIs(bad["isError"], True)
        self.assertEqual(replies[-1]["error"]["code"], -32602)
        self.assertNotIn("result", replies[-1])


class JudgeHandlerTests(unittest.TestCase):
    def invoke_judge(self, request, path="/judge", **server_options):
        body = encode(request).encode("utf-8")
        header = (
            f"POST {path} HTTP/1.1\r\nHost: localhost\r\nContent-Type: application/json\r\n"
            f"Content-Length: {len(body)}\r\nConnection: close\r\n\r\n"
        ).encode("ascii")
        connection = Mock(spec=["makefile", "sendall", "settimeout"])
        connection.makefile.return_value = io.BytesIO(header + body)
        # 执行标准库的请求解析和示例处理器，避免依赖测试环境开放 TCP 端口。
        with patch.object(local_http_judge, "HTTPServer") as server_factory:
            server = local_http_judge.create_server(**server_options)
            handler = server_factory.call_args.args[1]
        with redirect_stderr(io.StringIO()):
            handler(connection, ("127.0.0.1", 12345), server)
        response = b"".join(call.args[0] for call in connection.sendall.call_args_list)
        response_head, data = response.split(b"\r\n\r\n", 1)
        return int(response_head.split(b" ", 2)[1]), json.loads(data)

    def test_default_rule_and_request_validation(self):
        request = {"input": "应选择保留", "options": ["丢弃", "保留"], "instruction": "选一项"}
        status, response = self.invoke_judge(request)
        self.assertEqual(status, 200)
        self.assertEqual(response, {"choice": "保留", "usage": {"input": 0, "output": 0}})
        self.assertEqual(self.invoke_judge({**request, "options": ["保留", "保留"]})[0], 400)
        self.assertEqual(self.invoke_judge({**request, "max_tokens": True})[0], 400)
        self.assertEqual(self.invoke_judge(request, path="/unknown")[0], 404)

    def test_injected_judge_receives_original_request_and_validates_choice(self):
        request = {
            "input": "要评判的内容", "options": ["A", "B"], "instruction": "选一项",
            "model": "local-cpu", "max_tokens": 8,
        }
        result = {"choice": "B", "model": "local-cpu", "id": "result-1", "usage": {"input": 3, "output": 1}}
        judge = Mock(return_value=result)
        self.assertEqual(self.invoke_judge(request, judge=judge), (200, result))
        judge.assert_called_once_with(request)
        self.assertEqual(self.invoke_judge(request, judge=lambda req: {"choice": "C"})[0], 500)
