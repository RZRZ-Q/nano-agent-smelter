"""Python 3.10+ 标准库 MCP stdio 工具示例。"""

import ast
import json
import math
import operator
import statistics
import sys


PROTOCOL_VERSIONS = ("2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05")
MAX_MESSAGE_BYTES = 1024 * 1024
MAX_VALUES = 1000
MAX_EXPRESSION_LENGTH = 512
MAX_EXPONENT = 100
BINARY_OPERATORS = {
    ast.Add: operator.add,
    ast.Sub: operator.sub,
    ast.Mult: operator.mul,
    ast.Div: operator.truediv,
    ast.FloorDiv: operator.floordiv,
    ast.Mod: operator.mod,
    ast.Pow: operator.pow,
}
UNARY_OPERATORS = {ast.UAdd: operator.pos, ast.USub: operator.neg}


def finite_number(value):
    if type(value) not in (int, float) or not math.isfinite(value):
        raise ValueError("只接受有限实数")
    return value


def stats_summary(values):
    if not isinstance(values, list) or not 1 <= len(values) <= MAX_VALUES:
        raise ValueError(f"values 须包含 1 至 {MAX_VALUES} 个数")
    for value in values:
        finite_number(value)
    return {
        "count": len(values),
        "sum": math.fsum(values),
        "min": min(values),
        "max": max(values),
        "mean": statistics.fmean(values),
        "median": statistics.median(values),
    }


def evaluate_node(node):
    if isinstance(node, ast.Constant):
        return finite_number(node.value)
    if isinstance(node, ast.UnaryOp) and type(node.op) in UNARY_OPERATORS:
        return UNARY_OPERATORS[type(node.op)](evaluate_node(node.operand))
    if isinstance(node, ast.BinOp) and type(node.op) in BINARY_OPERATORS:
        left = evaluate_node(node.left)
        right = evaluate_node(node.right)
        if isinstance(node.op, ast.Pow) and abs(right) > MAX_EXPONENT:
            raise ValueError(f"指数绝对值须小于等于 {MAX_EXPONENT}")
        return finite_number(BINARY_OPERATORS[type(node.op)](left, right))
    raise ValueError("只支持数值常量、括号、正负号和 + - * / // % **")


def eval_expression(expression):
    if not isinstance(expression, str) or not 1 <= len(expression) <= MAX_EXPRESSION_LENGTH:
        raise ValueError(f"expression 须为 1 至 {MAX_EXPRESSION_LENGTH} 字符的字符串")
    return {"result": evaluate_node(ast.parse(expression.strip(), mode="eval").body)}


TOOLS = {
    "stats_summary": (
        stats_summary,
        "计算数值列表的个数、总和、最小值、最大值、均值和中位数。",
        "values",
        {"type": "array", "items": {"type": "number"}, "minItems": 1, "maxItems": MAX_VALUES},
    ),
    "eval_expression": (
        eval_expression,
        "计算算术表达式，支持数值常量、括号、正负号和 + - * / // % **。",
        "expression",
        {"type": "string", "minLength": 1, "maxLength": MAX_EXPRESSION_LENGTH},
    ),
}


def call_tool(name, args):
    handler, _, argument, _ = TOOLS[name]
    try:
        if not isinstance(args, dict) or args.keys() != {argument}:
            raise ValueError(f"必须且只能提供 {argument}")
        result = handler(args[argument])
        return {
            "content": [{"type": "text", "text": json.dumps(result, allow_nan=False)}],
            "structuredContent": result,
        }
    except SyntaxError:
        error = "表达式语法无效"
    except ArithmeticError:
        error = "计算超出有限实数范围或发生除零"
    except ValueError as exc:
        error = str(exc)
    return {"content": [{"type": "text", "text": error}], "isError": True}


def rpc_error(request_id, code, message):
    return {"jsonrpc": "2.0", "id": request_id, "error": {"code": code, "message": message}}


def dispatch(message):
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0" or not isinstance(message.get("method"), str):
        return rpc_error(None, -32600, "无效的 JSON-RPC 请求")
    # notifications/initialized 和其他通知都省略 id，协议不回包。
    if "id" not in message:
        return None
    request_id = message["id"]
    if type(request_id) not in (int, str):
        return rpc_error(None, -32600, "无效的 JSON-RPC 请求 ID")
    method = message["method"]
    params = message.get("params", {})
    if not isinstance(params, dict):
        return rpc_error(request_id, -32602, "params 须为对象")

    if method == "initialize":
        version = params.get("protocolVersion")
        result = {
            "protocolVersion": version if version in PROTOCOL_VERSIONS else PROTOCOL_VERSIONS[0],
            "capabilities": {"tools": {}},
            "serverInfo": {"name": "python-stdlib-tools", "version": "1.0.0"},
        }
    elif method == "ping":
        result = {}
    elif method == "tools/list":
        result = {"tools": [
            {
                "name": name,
                "description": description,
                "inputSchema": {
                    "type": "object",
                    "properties": {argument: schema},
                    "required": [argument],
                    "additionalProperties": False,
                },
                "annotations": {"readOnlyHint": True},
            }
            for name, (_, description, argument, schema) in TOOLS.items()
        ]}
    elif method == "tools/call":
        name = params.get("name")
        if not isinstance(name, str) or name not in TOOLS:
            return rpc_error(request_id, -32602, "未知工具")
        result = call_tool(name, params.get("arguments", {}))
    else:
        return rpc_error(request_id, -32601, "未知的 JSON-RPC 方法")
    return {"jsonrpc": "2.0", "id": request_id, "result": result}


def main():
    stream = sys.stdin.buffer
    while line := stream.readline(MAX_MESSAGE_BYTES + 1):
        if len(line) > MAX_MESSAGE_BYTES:
            while line and not line.endswith(b"\n"):
                line = stream.readline(MAX_MESSAGE_BYTES + 1)
            reply = rpc_error(None, -32700, "JSON-RPC 消息超过大小上限")
        elif line.strip():
            try:
                message = json.loads(line.decode("utf-8"))
            except (ValueError, RecursionError):
                reply = rpc_error(None, -32700, "无效的 JSON")
            else:
                reply = dispatch(message)
        else:
            continue
        if reply is not None:
            print(json.dumps(reply, allow_nan=False), flush=True)


if __name__ == "__main__":
    main()
