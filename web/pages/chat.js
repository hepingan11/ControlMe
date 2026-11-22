export function createPage(root, context) {
  const { state, showToast, escapeHtml } = context;
  const $ = (selector) => root.querySelector(selector);
  function renderMessages(messages) {
    const feed = $("#chatFeed");
    if (!messages.length) {
      feed.innerHTML = '<div class="loading-state">还没有读取到聊天记录</div>';
      return;
    }
    feed.innerHTML = messages.map((message) => {
      const mine = /^(我|机器人|Minecraft AI)/u.test(message.text ?? "") || message.mine;
      return `<div class="chat-message ${mine ? "me" : ""}">
        <div class="chat-avatar">${mine ? "AI" : "MC"}</div>
        <div class="bubble-wrap"><div class="bubble">${escapeHtml(message.text ?? "")}</div><div class="message-meta">${escapeHtml(message.time ?? "刚刚")} · ${mine ? "Minecraft AI" : "游戏聊天"}</div></div>
      </div>`;
    }).join("");
    feed.scrollTop = feed.scrollHeight;
  }

  async function sendMessage(event) {
    event.preventDefault();
    const input = $("#messageInput");
    const message = input.value.trim();
    if (!message) return;
    if (message.length > 256 || /[\r\n]/u.test(message)) {
      showToast("消息需要是 1～256 个字符，且不能换行");
      return;
    }
    if (state.windows.length === 0) {
      showToast("当前没有可操作的 Minecraft 窗口");
      return;
    }
    if (state.windows.length > 1 && !state.selectedWindowId) {
      showToast("检测到多个 Minecraft 窗口，请先选择操作窗口");
      document.querySelector("#windowSelect").focus();
      return;
    }
    const button = $(".send-button");
    button.disabled = true;
    try {
      const response = await fetch("/api/message", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ message, windowId: state.selectedWindowId }) });
      const result = await response.json();
      if (!response.ok || !result.ok) throw new Error(result.error || "发送失败");
      state.messages.push({ time: new Date().toLocaleTimeString("zh-CN", { hour12: false }), text: message, mine: true });
      state.messages = state.messages.slice(-100);
      renderMessages(state.messages);
      input.value = "";
      showToast("消息已发送到 Minecraft");
    } catch (error) {
      showToast(error.message || "发送失败");
    } finally {
      button.disabled = false;
    }
  }

  $("#messageForm").addEventListener("submit", sendMessage);
  let loading = false;
  return { focus: () => $("#messageInput").focus(), refresh: async () => {
    if (loading) return;
    loading = true;
    try {
      const response = await fetch("/api/chat?limit=100", { cache: "no-store" });
      const chat = await response.json();
      if (!response.ok || !chat.ok) throw new Error(chat.error || "聊天记录读取失败");
      const changed = JSON.stringify(state.messages) !== JSON.stringify(chat.messages);
      state.messages = chat.messages;
      if (changed || !$(".chat-message")) renderMessages(state.messages);
    } catch (error) {
      if (!state.messages.length) $("#chatFeed").innerHTML = `<div class="loading-state">${escapeHtml(error.message)}</div>`;
    } finally { loading = false; }
  } };
}
