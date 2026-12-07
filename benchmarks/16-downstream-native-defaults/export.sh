#!/bin/sh
# 用上游索引导出最终工作树，包含原本受跟踪、同时命中 .gitignore 的文件。
set -eu
base=$1
out=$2
GIT_INDEX_FILE=$out/grading.index
export GIT_INDEX_FILE
git read-tree "$base"
git add -A -- .
git diff --cached --binary --no-ext-diff --no-textconv --no-renames "$base" > "$out/candidate.patch"
git diff --cached --name-status "$base" > "$out/changes.txt"
git write-tree > "$out/delivery-tree"
