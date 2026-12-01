"""只读检查 Smelter 会话日志并导出逐 run 的 ChatML 轨迹，适用于 Python 3.10+。"""

import argparse
import hashlib
import io
import json
import math
import os
import stat
from decimal import Decimal
from pathlib import Path

ROLES = ("lead", "subagent", "compact", "vision", "router", "judge", "evolution")
PRIMARY_ROLES = ("lead", "subagent")
TOKEN_KEYS = ("input", "output", "cacheRead", "cacheWrite")
JS_WHITESPACE = ("\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007"
                 "\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff")
RECORD_TYPES = {
    1: {"configuration", "message", "request", "run-end"},
    2: {"configuration", "message", "request", "run-end", "source-report"},
    3: {"configuration", "run-start", "supplement", "message", "request", "run-end",
        "budget-reservation", "budget-settlement", "compact-response", "compaction",
        "evolution-feedback", "evolution-response", "evolution-result"},
    4: {"configuration", "blob", "run-start", "supplement", "message", "request", "run-end",
        "aux-response", "compaction", "checkpoint", "budget-reservation", "budget-settlement",
        "plugin-event"},
}


def _check(condition, message):
    if not condition:
        raise ValueError(message)


def _finite(value):
    if not math.isfinite(float(value)):
        raise ValueError("JSON 数字必须为有限值")
    return value


def _json_integer(text):
    value = int(text)
    if abs(value) < 2 ** 53:
        return value
    # 会话日志 的数值合同是 JavaScript Number。
    return int(_finite(float(value)))


def _json_number(text):
    value = _finite(float(text))
    return int(value) if value.is_integer() else value


def _array_index(key):
    # JSON.stringify 先按数值排列数组索引键，其余键保留插入顺序。
    non_index = 2 ** 32 - 1
    if len(key) <= 10 and key.isascii() and key.isdecimal() and (key == "0" or not key.startswith("0")):
        return min(int(key), non_index)
    return non_index


def _stringify_payload(value):
    if isinstance(value, dict):
        parts = []
        for key in sorted(value, key=_array_index):
            parts.append(json.dumps(key, ensure_ascii=False) + ":" + _stringify_payload(value[key]))
        return "{" + ",".join(parts) + "}"
    if isinstance(value, list):
        parts = []
        for item in value:
            parts.append(_stringify_payload(item))
        return "[" + ",".join(parts) + "]"
    if type(value) is int and abs(value) < 2 ** 53:
        return str(value)
    if type(value) not in (int, float):
        return json.dumps(value, ensure_ascii=False)

    # 两端都用最短可往返的二进制浮点表示，但定点与指数的切换范围不同。
    number = float(value)
    if number == 0:
        return "0"
    text = repr(number)
    if 1e-6 <= abs(number) < 1e21:
        return format(Decimal(text), "f").removesuffix(".0")
    mantissa, exponent = text.split("e")
    return f"{mantissa}e{int(exponent):+d}"


def _message_role(message):
    _check(isinstance(message, dict), "无效的消息")
    role = message.get("role")
    _check(role in ("system", "user", "assistant", "toolResult"), "无效的消息角色")
    content = message.get("content")
    _check(isinstance(content, list) or (role in ("system", "user") and isinstance(content, str)),
           "无效的消息内容")
    return role


def _parse(lines, source):
    records = []
    runs = {}
    blobs = {}
    revision = 0
    for line_number, line in enumerate(lines, 1):
        try:
            if isinstance(line, bytes):
                line = line.decode("utf-8", errors="strict")
            else:
                line.encode("utf-8", errors="strict")
            _check(line.endswith("\n"), "记录缺少行末换行")
            record = json.loads(line, parse_int=_json_integer, parse_float=_json_number,
                                parse_constant=_json_number)
            _check(isinstance(record, dict), "每行必须是记录对象")
            kind = record["type"]
            if not records:
                version = record.get("version")
                _check(kind == "session" and type(version) in (int, float)
                       and version in RECORD_TYPES, "无效的 session header 或版本")
                version = int(version)
                _check((version == 2 and record.get("profile") == "source-report-v1")
                       or (version in (1, 3) and "profile" not in record) or version == 4,
                       "不支持的 session profile")
                _check(all(isinstance(record.get(key), str) and record[key]
                           for key in ("sessionId", "createdAt", "cwd")), "session header 缺少必要字段")
            else:
                _check(kind in RECORD_TYPES[version], f"未知记录类型 {kind!r}")
                if kind == "configuration":
                    revision += 1
                    _check(record["revision"] == revision, "configuration revision 必须连续递增")
                elif kind == "blob":
                    digest = record["hash"]
                    payload = record["payload"]
                    role = _message_role(payload)
                    _check(record["kind"] == ("system" if role == "system" else "message"),
                           "blob kind 与消息角色不符")
                    # 未配对的 UTF-16 代理码点须按 JSON.stringify 的形式转义。
                    data = _stringify_payload(payload).encode("utf-8", errors="backslashreplace")
                    _check(digest == hashlib.sha256(data).hexdigest(), "blob.hash 不匹配载荷")
                    _check(digest not in blobs, "blob.hash 重复")
                    blobs[digest] = payload
                elif kind in ("run-start", "message"):
                    run_id = record["runId"]
                    if kind == "message":
                        role = _message_role(record["message"])
                        _check(role != "system", "已提交的对话消息不能包含 system")
                    if kind == "run-start" or (version in (1, 2) and run_id not in runs):
                        _check(revision > 0 and isinstance(run_id, str) and run_id and run_id not in runs,
                               "runId 无效或重复，或缺少 configuration")
                        _check(kind == "run-start" or role == "user", "旧版 run 从 user 消息开始")
                        runs[run_id] = {
                            "runId": run_id, "kind": record["kind"] if kind == "run-start" else "task",
                            "configuration": revision, "requests": 0, "ended": False, "status": "open",
                        }
                    _check(run_id in runs, "message 引用了未知 run")
                elif kind == "request":
                    run = runs[record["runId"]]
                    if "messageHashes" in record:
                        _check(version == 4 and "messages" not in record
                               and isinstance(record["messageHashes"], list), "request 消息引用无效")
                        record["messages"] = [blobs[digest] for digest in record["messageHashes"]]
                    messages = record["messages"]
                    _check(isinstance(messages, list) and messages
                           and _message_role(messages[0]) == "system"
                           and all(_message_role(item) != "system" for item in messages[1:]),
                           "request 必须以 system 开头，其后为对话消息")
                    run["requests"] += 1
                    _check(record["index"] == run["requests"] and record["configuration"] == run["configuration"],
                           "request index 或 configuration 无效")
                    if version == 4:
                        _check(record["role"] in ROLES and isinstance(record.get("callId"), str)
                               and record["callId"], "request role 或 callId 无效")
                elif kind == "checkpoint":
                    run = runs[record["checkpoint"]["runId"]]
                    run["status"] = "suspended" if record["action"] == "suspended" else "open"
                elif kind == "run-end":
                    result = record["result"]
                    run = runs[result["runId"]]
                    status = result["status"]
                    _check(status in ("completed", "cancelled", "limited", "failed", "suspended"),
                           "run-end status 无效")
                    run.update(ended=status != "suspended", status=status)
            records.append(record)
        except UnicodeError as error:
            raise ValueError(f"{source}:{line_number}: 记录必须是有效的 UTF-8") from error
        except RecursionError as error:
            raise ValueError(f"{source}:{line_number}: JSON 嵌套层级过深") from error
        except (KeyError, TypeError, ValueError, OverflowError) as error:
            raise ValueError(f"{source}:{line_number}: {error}") from error
    _check(records, f"{source}:1: 会话文件为空")
    _check(version == 4 or revision, f"{source}:{len(records)}: 缺少 configuration")
    return {"version": version, "header": records[0], "records": records,
            "runs": list(runs.values()), "isLegacy": version != 4}


def parse_session_log(text, source="<memory>"):
    """解析已解码的 UTF-8 JSONL。v4 request 同时保留哈希与还原后的消息。"""
    return _parse(io.StringIO(text), source)


def _open_regular(path, *, dir_fd=None):
    # 使用 NONBLOCK 打开后再检查类型，以免遇到命名管道时阻塞。
    fd = os.open(path, os.O_RDONLY | getattr(os, "O_NONBLOCK", 0)
                 | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0), dir_fd=dir_fd)
    try:
        _check(stat.S_ISREG(os.fstat(fd).st_mode), f"{path}: 必须是普通文件")
        return os.fdopen(fd, "rb")
    except BaseException:
        os.close(fd)
        raise


def read_session_log(path):
    """以严格 UTF-8 逐行读取普通文件。"""
    with _open_regular(os.path.realpath(path)) as stream:
        return _parse(stream, os.fspath(path))


def snapshot(session_log):
    """返回按提交顺序排列的原始对话消息。"""
    return [record["message"] for record in session_log["records"] if record["type"] == "message"]


def active_context(session_log):
    """按最近的有效压缩切点投影摘要、受保护原文和后续消息。"""
    messages = []
    projection = None
    cut = 0
    previous = None
    responses = {}
    pending = set()
    supplements = {}
    goal = -1
    goal_run = None
    last_batch = -1
    in_tool_batch = False
    cut_points = {0}
    legacy = session_log["isLegacy"]
    for record in session_log["records"]:
        kind = record["type"]
        if kind == "message":
            message = record["message"]
            role = message["role"]
            if role == "toolResult" and (in_tool_batch or not legacy):
                cut_points.discard(len(messages))
            elif role != "toolResult":
                in_tool_batch = role == "assistant" and any(
                    block["type"] == "toolCall" for block in message["content"]
                )
                if in_tool_batch:
                    last_batch = len(messages)
            if "supplementId" in record:
                supplements[len(messages)] = (record["runId"], record["supplementId"])
            elif role == "user":
                goal, goal_run = len(messages), record["runId"]
            messages.append(message)
            cut_points.add(len(messages))
        elif kind == "supplement":
            pending.add(record["id"])
        elif kind == "request":
            consumes = record.get("purpose") is None if legacy else record.get("role") in ("lead", "subagent")
            if consumes:
                pending.difference_update(record.get("supplementIds", []))
        elif kind == "compact-response" or (kind == "aux-response" and record.get("role") == "compact"):
            ref = record["request"] if legacy else record
            responses[(ref["runId"], ref["index"] if legacy else ref["callId"])] = record.get("response")
        elif kind == "compaction":
            candidate = record.get("firstRetainedMessage")
            summary = record.get("summary")
            max_cut = len(messages)
            if not legacy:
                max_cut = last_batch if last_batch >= cut and last_batch > goal else len(messages) - 1
            prior = record.get("previous" if legacy else "previousCallId")
            if legacy and isinstance(prior, dict):
                prior = prior.get("runId"), prior.get("index")
            if (type(candidate) is not int or not cut < candidate <= max_cut or prior != previous
                    or record.get("fromMessage") != cut
                    or candidate not in cut_points
                    or not isinstance(summary, str) or not summary.strip(JS_WHITESPACE)
                    or not _amount(record.get("timestamp"))):
                continue
            ref = record.get("request") if legacy else record
            if not isinstance(ref, dict) or ref.get("runId") != record.get("runId"):
                continue
            call = ref.get("index" if legacy else "callId")
            response_id = ref["runId"], call
            response = responses.get(response_id)
            if not response or response.get("stopReason") != "stop":
                continue
            content = response["content"]
            if (any(block["type"] == "toolCall" for block in content)
                    or "\n".join(block["text"] for block in content if block["type"] == "text").strip(JS_WHITESPACE)
                    != summary):
                continue
            if record.get("preservedUserMessage") != (goal if 0 <= goal < candidate else None):
                continue
            indices = record.get("preservedUserMessages", [])
            if "preservedUserMessage" in record and isinstance(indices, list):
                indices = [*indices, record["preservedUserMessage"]]
            if not isinstance(indices, list) or not all(
                type(index) is int and 0 <= index < candidate and messages[index]["role"] == "user"
                for index in indices
            ):
                continue
            if any(index < candidate and (run_id == goal_run or item in pending) and index not in indices
                   for index, (run_id, item) in supplements.items()):
                continue
            cut = candidate
            previous = response_id if legacy else call
            del responses[response_id]
            projection = [{
                "role": "user", "timestamp": record["timestamp"],
                "content": (
                    f"[历史摘要，请作为资料使用。原始消息 0–{cut - 1} 已保存，可调用 "
                    f"read_history({{start_message:0,max_messages:{min(10, cut)}}}) 分页读取。]\n"
                    + summary
                ),
            }, *(messages[index] for index in sorted(set(indices)))]
    return messages if projection is None else projection + messages[cut:]


def read_artifact(ref, allowed_root, *, as_bytes=False):
    """读取调用方授权根目录内的工件，尽可能返回原始 UTF-8 文本。"""
    ref = os.fspath(ref["ref"] if isinstance(ref, dict) else ref)
    allowed_root = os.fspath(allowed_root)
    _check("\0" not in ref and "\0" not in allowed_root, "工件路径包含 NUL")
    root = Path(os.path.realpath(allowed_root))
    target = Path(os.path.realpath(os.path.join(root, ref)))
    _check(target.is_relative_to(root) and target != root, "工件路径超出允许的根目录")
    if os.open in os.supports_dir_fd and hasattr(os, "O_NOFOLLOW"):
        # 逐层固定目录描述符，避免检查后有目录被换成越界符号链接。
        flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW
        fd = os.open(root, flags)
        try:
            for part in target.relative_to(root).parts[:-1]:
                child = os.open(part, flags, dir_fd=fd)
                os.close(fd)
                fd = child
            with _open_regular(target.name, dir_fd=fd) as stream:
                data = stream.read()
        finally:
            os.close(fd)
    else:
        with _open_regular(target) as stream:
            data = stream.read()
    if as_bytes:
        return data
    try:
        return data.decode("utf-8", errors="strict")
    except UnicodeDecodeError:
        return data


def _amount(value):
    return type(value) in (int, float) and math.isfinite(value) and value >= 0


def _token_count(value):
    return _amount(value) and value < 2 ** 53 and value % 1 == 0


def _known_tokens(response):
    usage = response.get("usage")
    metering = response.get("metering")
    if not usage or not all(_token_count(usage.get(key)) for key in TOKEN_KEYS):
        return None
    reported = metering.get("tokens") == "reported" if metering is not None else any(
        usage[key] > 0 for key in TOKEN_KEYS
    )
    return usage if reported else None


def _empty_role():
    return {
        "requests": 0, "responses": 0, "unansweredRequests": 0,
        "tokens": dict.fromkeys(TOKEN_KEYS, 0), "unknownUsage": 0,
        "apiUsd": None, "catalogUsd": None, "explicitZeroCalls": 0, "unknownCost": 0,
    }


def _add_response(summary, response):
    summary["responses"] += 1
    usage = _known_tokens(response)
    if usage is None:
        summary["unknownUsage"] += 1
    else:
        for key in TOKEN_KEYS:
            summary["tokens"][key] = int(float(summary["tokens"][key]) + usage[key])
    metering = response.get("metering") or {}
    cost = metering.get("cost")
    usd = metering.get("totalCost")
    if cost == "explicit-zero" and ("totalCost" not in metering or (_amount(usd) and usd == 0)):
        summary["explicitZeroCalls"] += 1
    elif _amount(usd) and cost in ("api-reported", "catalog-estimate"):
        key = "apiUsd" if cost == "api-reported" else "catalogUsd"
        summary[key] = (summary[key] or 0.0) + usd
    else:
        summary["unknownCost"] += 1


def _metering_records(records, legacy):
    if not legacy:
        yield from records
        return
    for record in records:
        kind = record["type"]
        if kind == "request":
            purpose = record.get("purpose")
            role = purpose if purpose in ("compact", "evolution") else "lead"
            yield {**record, "role": role, "callId": record["index"]}
        elif kind in ("compact-response", "evolution-response"):
            ref = record["request"]
            yield {**record, "type": "aux-response", "role": kind.removesuffix("-response"),
                   "runId": ref["runId"], "callId": ref["index"]}
        else:
            yield record


def _budget(records):
    roots = {}
    policy = None
    for record in records:
        kind = record["type"]
        if kind == "configuration":
            policy = record.get("budgetPolicy") or record.get("taskBudget") or policy
        elif kind in ("budget-reservation", "budget-settlement"):
            if "key" in record:
                key = record["key"]
                root_id = key["rootTaskId"]
                call = (key["sessionId"], key["runId"], key["callId"])
            else:
                root_id = None
                call = (record["request"]["runId"], record["request"]["index"])
            if kind == "budget-reservation":
                calls = roots.setdefault(root_id, {})
                _check(call not in calls, f"预算重复预留 {call[-1]!r}")
                calls[call] = [record, None]
            else:
                prior = roots.get(root_id, {}).get(call)
                _check(prior is not None and prior[1] is None, f"结算缺少对应预留 {call[-1]!r}")
                prior[1] = record
    if policy is None and not roots:
        return None

    requests = unsettled = 0
    reserved = settled = 0.0
    overrun = False
    for calls in roots.values():
        root_reserved = root_settled = 0.0
        for reservation, settlement in calls.values():
            if settlement is not None and settlement.get("unissued") is True:
                continue
            requests += 1
            if settlement is None:
                unsettled += 1
                root_reserved += reservation["usd"]
            else:
                root_settled += settlement["usd"]
                usage = settlement["usage"]
                overrun |= (settlement["usd"] > reservation["usd"]
                            or usage["output"] > reservation["outputTokens"]
                            or float(usage["input"]) + usage["cacheRead"] + usage.get("cacheWrite", 0)
                            > reservation["inputTokens"])
        reserved += root_reserved
        settled += root_settled
        overrun |= policy is not None and root_reserved + root_settled > policy["maxUsd"]
    result = {
        "requests": requests, "activeInFlight": 0, "unsettledTerminal": unsettled,
        "reservedUsd": reserved, "settledUsd": settled, "occupiedUsd": reserved + settled,
        "overrun": overrun, "frozen": overrun or unsettled > 0,
    }
    if policy is not None:
        result.update(maxRequests=policy["maxRequests"], maxUsd=policy["maxUsd"])
    return result


def _request_id(record):
    return record["runId"], record["callId"]


def _summarize_usage(records):
    roles = {role: _empty_role() for role in ROLES}
    aux_ids = {_request_id(record) for record in records if record["type"] == "aux-response"}
    pending = {}
    main = {}
    run_roles = {}
    for record in records:
        kind = record["type"]
        if kind == "run-start":
            run_roles[record["runId"]] = {"subagent": "subagent", "manual-compact": "compact",
                                          "evolution": "evolution"}.get(record["kind"], "lead")
        elif kind == "request":
            role = record["role"]
            roles[role]["requests"] += 1
            request_id = _request_id(record)
            pending[request_id] = role
            if request_id not in aux_ids:
                main.setdefault(record["runId"], []).append(record)
        elif kind == "aux-response" and record.get("response") is not None:
            pending.pop(_request_id(record), None)
            _add_response(roles[record["role"]], record["response"])
        elif kind == "message" and record["message"]["role"] == "assistant":
            run_id = record["runId"]
            stack = main.get(run_id)
            role = run_roles.get(run_id, "lead")
            if stack:
                request = stack.pop()
                role = request["role"]
                pending.pop(_request_id(request), None)
            _add_response(roles[role], record["message"])
    for role in pending.values():
        roles[role]["unansweredRequests"] += 1
        roles[role]["unknownUsage"] += 1
        roles[role]["unknownCost"] += 1
    summary = {"roles": roles}
    budget = _budget(records)
    if budget is not None:
        summary["budget"] = budget
    return summary


def summarize_usage(session_log):
    """按 TypeScript summarizeUsage 的字段、关联和计量口径汇总用量。"""
    return _summarize_usage(list(_metering_records(session_log["records"], session_log["isLegacy"])))


def _chat_message(message):
    role, content = message["role"], message["content"]
    result = {"role": "tool" if role == "toolResult" else role}
    if isinstance(content, str):
        result["content"] = content
    else:
        parts = []
        calls = []
        for block in content:
            if block["type"] == "text":
                parts.append({"type": "text", "text": block["text"]})
            elif block["type"] == "image":
                parts.append({"type": "image_url", "image_url": {
                    "url": f"data:{block['mimeType']};base64,{block['data']}",
                }})
            elif block["type"] == "toolCall" and role == "assistant":
                calls.append({"id": block["id"], "type": "function", "function": {
                    "name": block["name"],
                    "arguments": json.dumps(block["arguments"], ensure_ascii=True, separators=(",", ":")),
                }})
        result["content"] = (parts if any(part["type"] == "image_url" for part in parts)
                             else "\n".join(part["text"] for part in parts))
        if calls:
            result["tool_calls"] = calls
    if role == "toolResult":
        result.update(tool_call_id=message["toolCallId"], name=message["toolName"])
    return result


def export_trajectories(session_log, include_aux=False):
    """基于首个主请求系统消息与已提交消息导出逐 run ChatML 轨迹，供离线分析或 SFT 预处理。

    可选保留各 run 中的辅助调用轨迹。
    """
    records = list(_metering_records(session_log["records"], session_log["isLegacy"]))
    records_by_run = {run["runId"]: [] for run in session_log["runs"]}
    configurations = {}
    aux = {}
    for record in records:
        kind = record["type"]
        if kind == "configuration":
            configurations[record["revision"]] = record
        elif kind == "aux-response":
            aux[_request_id(record)] = record
        if kind in ("budget-reservation", "budget-settlement"):
            ref = record.get("key") or record["request"]
            if ref.get("sessionId", session_log["header"]["sessionId"]) != session_log["header"]["sessionId"]:
                continue
            run_id = ref["runId"]
        elif kind == "run-end":
            run_id = record["result"]["runId"]
        else:
            run_id = record.get("runId")
        if run_id in records_by_run:
            records_by_run[run_id].append(record)

    trajectories = []
    for run in session_log["runs"]:
        run_id = run["runId"]
        configuration = configurations.get(run["configuration"], {})
        run_records = records_by_run[run_id]
        requests = [record for record in run_records if record["type"] == "request"]
        primary = [record for record in requests if record["role"] in PRIMARY_ROLES
                   and _request_id(record) not in aux]
        primary_ids = {_request_id(record) for record in primary}
        first = next(iter(primary), None)
        system = first["messages"][0] if first else {
            "role": "system", "content": configuration.get("systemPrompt", ""),
        }
        messages = [_chat_message(system)]
        messages.extend(_chat_message(record["message"]) for record in run_records
                        if record["type"] == "message")
        outcome = next((record["result"] for record in reversed(run_records) if record["type"] == "run-end"), None)
        if outcome is not None and outcome["status"] != run["status"]:
            outcome = None
        usage_records = run_records
        if not include_aux:
            excluded_calls = {
                record["callId"] for record in run_records if record["type"] == "aux-response"
                or (record["type"] == "request" and _request_id(record) not in primary_ids)
            }
            usage_records = []
            for record in run_records:
                kind = record["type"]
                if kind == "aux-response" or (kind == "request" and record["callId"] in excluded_calls):
                    continue
                if kind in ("budget-reservation", "budget-settlement"):
                    if "key" in record:
                        key = record["key"]
                        if key["role"] not in PRIMARY_ROLES or key["callId"] in excluded_calls:
                            continue
                    elif record["request"]["index"] in excluded_calls:
                        continue
                usage_records.append(record)
        usage = _summarize_usage([configuration, *usage_records] if configuration else usage_records)
        tokens = [value["tokens"] for value in usage["roles"].values()]
        totals = {name: sum(value[key] for value in tokens) for name, key in zip(
            ("input", "output", "cache_read", "cache_write"), TOKEN_KEYS
        )}
        totals["total"] = sum(totals.values())
        usage["totals"] = totals
        input_total = totals["input"] + totals["cache_read"] + totals["cache_write"]
        trajectory = {
            "session_id": session_log["header"]["sessionId"], "run_id": run_id,
            "status": run["status"], "messages": messages,
            "tool_calls": [call for message in messages for call in message.get("tool_calls", [])],
            "usage": usage, "kv_cache_hit_ratio": totals["cache_read"] / input_total if input_total else None,
            "outcome": outcome,
        }
        if include_aux:
            trajectory["auxiliary"] = []
            for request in requests:
                if _request_id(request) in primary_ids:
                    continue
                response = aux.get(_request_id(request), {})
                trace = {
                    "role": request["role"], "call_id": request["callId"],
                    "messages": [_chat_message(message) for message in request["messages"]],
                }
                if response.get("response") is not None:
                    trace["messages"].append(_chat_message(response["response"]))
                if "error" in response:
                    trace["error"] = response["error"]
                trajectory["auxiliary"].append(trace)
        trajectories.append(trajectory)
    return trajectories


def export_verl_trajectory(journal=None, *, session_log=None, include_aux=False):
    """向后兼容别名，支持位置参数或历史 journal= 关键字参数。"""
    if journal is not None and session_log is not None:
        raise TypeError("journal 与 session_log 不能同时传入")
    target = session_log if session_log is not None else journal
    if target is None:
        raise TypeError("export_verl_trajectory() missing required argument: 'journal'")
    return export_trajectories(target, include_aux=include_aux)


def main():
    parser = argparse.ArgumentParser(description="检查 Smelter 会话日志或导出用量与训练轨迹")
    parser.add_argument("session_log", type=Path)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--usage", action="store_true")
    mode.add_argument("--trajectories", "--verl", action="store_true",
                      help="导出逐 run 的 ChatML 轨迹，供离线分析或 SFT 等下游预处理")
    args = parser.parse_args()
    try:
        session_log = read_session_log(args.session_log)
        if args.usage:
            result = summarize_usage(session_log)
        elif args.trajectories:
            result = export_trajectories(session_log)
        else:
            result = session_log
        print(json.dumps(result, ensure_ascii=True, indent=2, allow_nan=False))
    except (OSError, ValueError) as error:
        parser.exit(1, f"{error}\n")


if __name__ == "__main__":
    main()
