#!/bin/bash
# Local test credentials only. Only look up chats when the user leaves Chat ID blank.
set +x
set -euo pipefail
umask 077
[[ -t 0 && -t 1 && ( $# == 0 || ( $# == 1 && $1 == --chat-id ) ) ]] || { echo '请在本机交互终端运行，不要传入凭据。'; exit 1; }
dir="$HOME/.config/local-ai-agent/telegram"
mkdir -p "$dir"
[[ ! -L "$dir" && -O "$dir" ]] || { echo '请检查目录所有者和链接。'; exit 1; }
chmod 700 "$dir"
file="$dir/credentials"
if [[ "${1:-}" == --chat-id ]]; then
  [[ -f "$file" && -O "$file" && ! -L "$file" ]] || { echo '未找到可用的本机凭据文件。'; exit 1; }
  IFS= read -r bot_token < "$file"
  echo '保留已配置的 Bot Token，只更新 Chat ID。'
else
  if [[ -e "$file" || -L "$file" ]]; then
    echo "已存在 ${file}，未覆盖。可用 --chat-id 重新选择收件人。"
    exit 1
  fi
  IFS= read -rs -p 'Telegram Bot Token（输入隐藏） ' bot_token
  echo
fi
[[ "$bot_token" =~ ^[1-9][0-9]{0,19}:[a-zA-Z0-9_-]{30,128}$ ]] || { echo 'Bot Token 格式不正确，未保存。'; exit 1; }
IFS= read -rs -p 'Chat ID（输入隐藏，群组保留负号。新机器人可直接回车查询近期聊天） ' chat_id
echo
if [[ -z "$chat_id" ]]; then
  echo '仅适用于没有设置 Webhook 或运行其他轮询程序的专用机器人。'
  IFS= read -r -p '已向机器人发过 /start，查询近期聊天？[y/N] ' confirm
  [[ "$confirm" == y || "$confirm" == Y ]] || exit 1
  chat_id=$(python3 -I - 3<<<"$bot_token" <<'PYTHON'
import json, os, sys, urllib.request, urllib.error

class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None

try:
    token = os.fdopen(3).readline().strip()
    url = "https://api.telegram.org/bot" + token + "/getUpdates"
    with urllib.request.build_opener(NoRedirect).open(url, timeout=10) as response:
        updates = json.load(response)["result"]
    chats = {}
    for update in reversed(updates):
        chat = update.get("message", {}).get("chat", {})
        if chat.get("type") in ("private", "group", "supergroup"):
            chats.setdefault(chat["id"], chat)
    if not chats:
        sys.exit("没有找到聊天。请先在新机器人的对话框里发送 /start，再运行脚本。")
    with open("/dev/tty") as tty:
        for n, (key, chat) in enumerate(chats.items(), 1):
            name = chat.get("title") or chat.get("first_name", "")
            label = name + " @" + chat["username"] if chat.get("username") else name
            label = "".join(c for c in label if c.isprintable())[:80]
            print(n, chat["type"], label, key, file=sys.stderr)
        print("请核对收件人并输入序号（直接回车取消） ", end="", file=sys.stderr, flush=True)
        choice = tty.readline().strip()
        if not choice.isdecimal() or not 1 <= int(choice) <= len(chats):
            sys.exit("已取消，未保存。")
        print(list(chats)[int(choice)-1])
except urllib.error.HTTPError as error:
    sys.exit("Telegram 查询失败（HTTP %s），请检查 Token 和机器人接收更新的方式。" % error.code)
except Exception:
    sys.exit("无法查询聊天，请检查网络或手动填写 Chat ID。")
PYTHON
  )
fi
[[ "$chat_id" =~ ^-?[1-9][0-9]{0,15}$ && "${chat_id#-}" -le 9007199254740991 ]] || { echo 'Chat ID 必须是有效的非零数字 ID，未保存。'; exit 1; }
[[ "$chat_id" != "${bot_token%%:*}" ]] || { echo "这是机器人自己的 ID。请给机器人发送 /start，重新运行并在 Chat ID 处直接回车。"; exit 1; }
tmp=$(mktemp "$dir/.credentials.XXXXXX")
trap 'rm -f -- "$tmp"' EXIT
printf '%s\n%s\n' "$bot_token" "$chat_id" > "$tmp"
unset bot_token chat_id
if [[ "${1:-}" == --chat-id ]]; then
  mv -f "$tmp" "$file"
else
  ln "$tmp" "$file"
fi
echo "已保存到 ${file}，仅当前用户可读写。未发送消息。"
