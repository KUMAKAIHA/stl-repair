#!/usr/bin/env python3
"""本地版启动器：起一个只读静态服务，浏览器自动打开。

为什么还需要一个小服务：
  浏览器对 file:// 的模块加载（import ES module）有 CORS 限制，
  直接用 file:// 双击 index.html 会失败。这个脚本只做静态文件服务，
  不做任何计算——所有网格处理仍在你本机浏览器里完成。

用法：
  python serve.py                # 端口 8777，自动打开浏览器
  python serve.py --port 9000
  python serve.py --no-open
"""
import argparse
import http.server
import os
import socket
import socketserver
import sys
import threading
import webbrowser
from functools import partial

HERE = os.path.dirname(os.path.abspath(__file__))


class Handler(http.server.SimpleHTTPRequestHandler):
    def guess_type(self, path):
        # 确保 .js / .mjs 用正确的 MIME（否则 ES module 会被拒）
        if path.endswith('.js') or path.endswith('.mjs'):
            return 'text/javascript'
        if path.endswith('.wasm'):
            return 'application/wasm'
        return super().guess_type(path)

    def log_message(self, fmt, *args):
        pass   # 安静模式

    def end_headers(self):
        # 本地文件不缓存，避免改代码后还要清缓存
        self.send_header('Cache-Control', 'no-store')
        super().end_headers()


def pick_port(start: int) -> int:
    for p in range(start, start + 40):
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            try:
                s.bind(('127.0.0.1', p))
                return p
            except OSError:
                continue
    raise SystemExit(f'找不到可用端口（试过 {start}~{start+39}）')


def main():
    ap = argparse.ArgumentParser(description='本地 STL/OBJ 修复工具')
    ap.add_argument('--port', type=int, default=8777)
    ap.add_argument('--no-open', action='store_true')
    args = ap.parse_args()

    port = pick_port(args.port)
    handler = partial(Handler, directory=HERE)
    socketserver.TCPServer.allow_reuse_address = True
    with socketserver.TCPServer(('127.0.0.1', port), handler) as httpd:
        url = f'http://127.0.0.1:{port}/'
        print('=' * 56)
        print('  本地 STL / OBJ 修复工具已启动')
        print(f'  地址：{url}')
        print('  全部计算在本机浏览器内完成，文件不会上传')
        print('  按 Ctrl+C 退出')
        print('=' * 56)
        if not args.no_open:
            threading.Timer(0.6, lambda: webbrowser.open(url)).start()
        try:
            httpd.serve_forever()
        except KeyboardInterrupt:
            print('\n已停止')


if __name__ == '__main__':
    main()
