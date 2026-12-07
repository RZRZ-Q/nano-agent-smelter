#!/bin/sh
# 在空的当前目录恢复已校验的上游 Git 仓库，供求解和独立验收共用。
set -eu
archive=$1
revision=$2
tree=$3
mkdir .git
tar -xzf "$archive" -C .git
git config --file .git/config core.bare false
mkdir -p .git/info
if test "$tree" = 8e604a749c7746d7f019fdfac600cba3dd024153; then
  # 这两个故意损坏的编码样本在 Git 对象中就是非 UTF-8 字节。直接签出原始 blob。
  printf '%s\n' 'tests/roots/test-root/wrongenc.inc -working-tree-encoding' 'tests/roots/test-warnings/wrongenc.inc -working-tree-encoding' > .git/info/attributes
fi
git checkout --quiet --detach "$revision"
test "$(git rev-parse HEAD)" = "$revision"
test "$(git rev-parse 'HEAD^{tree}')" = "$tree"
test -z "$(git status --porcelain)"
