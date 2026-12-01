"""Python 3.10+ 标准库 local-http Judge 示例，在 loopback 的 /judge 提供服务。

默认规则以低延迟为目标，接入本地模型后的延迟取决于实际推理。
"""

import argparse
import json
import traceback
from collections.abc import Callable
from http.server import BaseHTTPRequestHandler, HTTPServer


HOST = "127.0.0.1"
DEFAULT_PORT = 8765
JUDGE_PATH = "/judge"
MAX_REQUEST_BYTES = 1024 * 1024
MAX_SAFE_INTEGER = 2**53 - 1
REQUEST_FIELDS = {"input", "options", "instruction", "model", "max_tokens"}


def nonblank(value):
    return isinstance(value, str) and bool(value.strip())


def validate_request(request):
    if not isinstance(request, dict) or not request.keys() <= REQUEST_FIELDS:
        raise ValueError("请求须为 local-http JSON 对象")
    if not nonblank(request.get("input")) or not nonblank(request.get("instruction")):
        raise ValueError("input 和 instruction 须为非空字符串")
    options = request.get("options")
    if (not isinstance(options, list) or not options or not all(map(nonblank, options))
            or len(set(options)) != len(options)):
        raise ValueError("options 须为互不重复的非空字符串列表")
    if "model" in request and not nonblank(request["model"]):
        raise ValueError("model 须为非空字符串")
    if "max_tokens" in request:
        limit = request["max_tokens"]
        if type(limit) is not int or not 1 <= limit <= MAX_SAFE_INTEGER:
            raise ValueError("max_tokens 须为正的安全整数")


def rule_judge(request: dict) -> dict:
    """返回输入中首个按选项顺序匹配的标签，否则选择第一个标签。"""
    text = request["input"].casefold()
    options = request["options"]
    choice = next((option for option in options if option.casefold() in text), options[0])
    # 规则直接选标签，确知本次模型输入和输出 token 均为零。
    return {"choice": choice, "usage": {"input": 0, "output": 0}}


def create_server(port: int = DEFAULT_PORT, judge: Callable[[dict], dict] = rule_judge) -> HTTPServer:
    """始终绑定 IPv4 loopback。注入的 judge 收到原始字段，须执行存在的 max_tokens。

    响应须包含原始选项中的 choice，可附带 model、id 和实测 usage。
    """
    class JudgeHandler(BaseHTTPRequestHandler):
        timeout = 5

        def send_json(self, status, body):
            self.send_response(status)
            self.send_header("Content-Type", "application/json; charset=utf-8")
            self.send_header("Content-Length", str(len(body)))
            self.end_headers()
            self.wfile.write(body)

        def do_POST(self):
            if self.path != JUDGE_PATH:
                self.send_json(404, b'{"error":"Not found"}')
                return
            try:
                size = int(self.headers.get("Content-Length", "0"))
                if not 1 <= size <= MAX_REQUEST_BYTES:
                    raise ValueError("Content-Length 超出请求大小范围")
                raw = self.rfile.read(size)
                if len(raw) != size:
                    raise ValueError("请求体不完整")
                request = json.loads(raw.decode("utf-8"))
                validate_request(request)
            except (ValueError, RecursionError) as exc:
                self.send_json(400, json.dumps({"error": str(exc)}).encode())
                return

            options = tuple(request["options"])
            try:
                result = judge(request)
                if not isinstance(result, dict) or result.get("choice") not in options:
                    raise ValueError("choice 须为原始选项中的一项")
                body = json.dumps(result, allow_nan=False).encode()
            except Exception:
                traceback.print_exc()
                self.send_json(500, b'{"error":"Judge failed"}')
                return
            self.send_json(200, body)

    return HTTPServer((HOST, port), JudgeHandler)


def main():
    parser = argparse.ArgumentParser(description="启动以低延迟为目标的 local-http Judge（仅监听 loopback 的 /judge）")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    args = parser.parse_args()
    with create_server(args.port) as server:
        print(f"http://{HOST}:{server.server_port}{JUDGE_PATH}", flush=True)
        try:
            server.serve_forever()
        except KeyboardInterrupt:
            pass


if __name__ == "__main__":
    main()
