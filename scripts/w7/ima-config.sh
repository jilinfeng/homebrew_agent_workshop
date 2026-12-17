#!/bin/bash
# Run from a local interactive terminal only. Never pass credentials as arguments.
set -eu
set +x
umask 077
dir="$HOME/.config/ima"
[[ -t 0 && -t 1 ]] || { echo '请在本机交互终端运行'; exit 1; }
mkdir -p "$dir"
[[ ! -L "$dir" && -O "$dir" ]] || exit 1
chmod 700 "$dir"
for f in client_id api_key; do
  if [[ -e "$dir/$f" || -L "$dir/$f" ]]; then
    echo "已存在 $dir/$f，未覆盖"
    exit 1
  fi
done
IFS= read -rs -p 'ima Client ID（输入隐藏） ' cid
echo
IFS= read -rs -p 'ima API Key（输入隐藏） ' key
echo
[[ -n "$cid" && -n "$key" && "$cid$key" != *[[:space:]]* ]] || { echo '凭据为空或含空白，未写入'; exit 1; }
set -C
printf '%s\n' "$cid" > "$dir/client_id"
printf '%s\n' "$key" > "$dir/api_key"
echo "已保存到 ${dir}，仅当前用户可读写"
