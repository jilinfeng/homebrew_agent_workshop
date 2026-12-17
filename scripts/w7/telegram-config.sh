#!/bin/bash
# Local test credentials only. No network requests or command-line secrets.
set +x
set -euo pipefail
umask 077
[[ -t 0 && -t 1 && $# == 0 ]] || { echo '请在本机交互终端运行，不要传入参数。'; exit 1; }
dir="$HOME/.config/local-ai-agent/telegram"
mkdir -p "$dir"
[[ ! -L "$dir" && -O "$dir" ]] || { echo '请检查目录所有者和链接。'; exit 1; }
chmod 700 "$dir"
file="$dir/credentials"
if [[ -e "$file" || -L "$file" ]]; then
  echo "已存在 $file，未覆盖。"
  exit 1
fi
IFS= read -rs -p 'Telegram Bot Token（输入隐藏） ' bot_token
echo
IFS= read -rs -p 'Telegram Chat ID（输入隐藏，群组保留负号） ' chat_id
echo
[[ "$bot_token" =~ ^[1-9][0-9]{0,19}:[a-zA-Z0-9_-]{30,128}$ ]] || { echo 'Bot Token 格式不正确，未保存。'; exit 1; }
[[ "$chat_id" =~ ^-?[1-9][0-9]{0,15}$ && "${chat_id#-}" -le 9007199254740991 ]] || { echo 'Chat ID 必须是有效的非零数字 ID，未保存。'; exit 1; }
tmp=$(mktemp "$dir/.credentials.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
printf '%s\n%s\n' "$bot_token" "$chat_id" > "$tmp"
unset bot_token chat_id
ln "$tmp" "$file"
echo "已保存到 $file，仅当前用户可读写。未发送消息。"
