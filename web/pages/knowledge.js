export function createPage(root, context) {
  const { state, showToast, escapeHtml } = context;
  const $ = (selector) => root.querySelector(selector);
  function resetKnowledgeForm() {
    $("#knowledgeId").value = "";
    $("#knowledgeTitle").value = "";
    $("#knowledgeKeywords").value = "";
    $("#knowledgeContent").value = "";
    $("#knowledgeEnabled").checked = true;
    $("#knowledgeForm").hidden = true;
  }

  function editKnowledge(entry) {
    $("#knowledgeId").value = entry.id;
    $("#knowledgeTitle").value = entry.title;
    $("#knowledgeKeywords").value = entry.keywords.join(", ");
    $("#knowledgeContent").value = entry.content;
    $("#knowledgeEnabled").checked = entry.enabled;
    $("#knowledgeForm").hidden = false;
    $("#knowledgeTitle").focus();
  }

  function renderKnowledge(data) {
    state.knowledgeEntries = Array.isArray(data?.entries) ? data.entries : [];
    $("#knowledgeCount").textContent = `${data?.enabled ?? state.knowledgeEntries.filter((entry) => entry.enabled).length} 条启用 / ${data?.total ?? state.knowledgeEntries.length} 条知识`;
    const list = $("#knowledgeList");
    if (!state.knowledgeEntries.length) {
      list.innerHTML = '<div class="loading-state">知识库还是空的，先新增一条知识</div>';
      return;
    }
    list.innerHTML = state.knowledgeEntries.map((entry) => `<article class="knowledge-entry ${entry.enabled ? "" : "disabled"}">
      <div class="knowledge-entry-main"><div class="knowledge-entry-title">${escapeHtml(entry.title)}<span>${entry.enabled ? "已启用" : "已停用"}</span></div><div class="knowledge-entry-keywords">${escapeHtml(entry.keywords.join(" · ") || "未设置关键词")}</div><p>${escapeHtml(entry.content)}</p></div>
      <div class="knowledge-entry-actions"><button type="button" data-knowledge-edit="${escapeHtml(entry.id)}">编辑</button><button type="button" data-knowledge-delete="${escapeHtml(entry.id)}">删除</button></div>
    </article>`).join("");
    list.querySelectorAll("[data-knowledge-edit]").forEach((button) => button.addEventListener("click", () => {
      const entry = state.knowledgeEntries.find((item) => item.id === button.dataset.knowledgeEdit);
      if (entry) editKnowledge(entry);
    }));
    list.querySelectorAll("[data-knowledge-delete]").forEach((button) => button.addEventListener("click", () => deleteKnowledge(button.dataset.knowledgeDelete)));
  }

  async function loadKnowledgeBase() {
    try {
      const response = await fetch("/api/knowledge-base", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "知识库读取失败");
      renderKnowledge(data);
    } catch (error) {
      $("#knowledgeList").innerHTML = `<div class="loading-state">${escapeHtml(error.message)}</div>`;
    }
  }

  async function saveKnowledge(event) {
    event.preventDefault();
    const status = $("#knowledgeSaveStatus");
    status.textContent = "保存中...";
    const payload = {
      id: $("#knowledgeId").value || undefined,
      title: $("#knowledgeTitle").value,
      keywords: $("#knowledgeKeywords").value,
      content: $("#knowledgeContent").value,
      enabled: $("#knowledgeEnabled").checked,
    };
    try {
      const response = await fetch("/api/knowledge-base", { method: payload.id ? "PUT" : "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(payload) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "知识条目保存失败");
      renderKnowledge(data);
      resetKnowledgeForm();
      status.textContent = "已保存";
      showToast("知识条目已保存");
    } catch (error) {
      status.textContent = error.message;
      showToast(error.message);
    }
  }

  async function deleteKnowledge(id) {
    if (!window.confirm("确定删除这条知识吗？")) return;
    try {
      const response = await fetch(`/api/knowledge-base?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "知识条目删除失败");
      renderKnowledge(data);
      showToast("知识条目已删除");
    } catch (error) {
      showToast(error.message);
    }
  }

  $("#knowledgeForm").addEventListener("submit", saveKnowledge);
  $("#newKnowledgeButton").addEventListener("click", () => { resetKnowledgeForm(); $("#knowledgeForm").hidden = false; $("#knowledgeTitle").focus(); });
  $("#cancelKnowledgeButton").addEventListener("click", resetKnowledgeForm);
  return { refresh: loadKnowledgeBase, poll: false };
}
