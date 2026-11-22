export function createPage(root, context) {
  const { state, showToast, escapeHtml } = context;
  const $ = (selector) => root.querySelector(selector);
  function renderExperiences(data) {
    state.experiences = Array.isArray(data?.entries) ? data.entries : [];
    const availableIds = new Set(state.experiences.map((entry) => entry.id));
    state.selectedExperienceIds = new Set([...state.selectedExperienceIds].filter((id) => availableIds.has(id)));
    const pending = data?.pending ?? state.experiences.filter((entry) => entry.status === "pending").length;
    const approved = data?.approved ?? state.experiences.filter((entry) => entry.status === "approved").length;
    $("#experienceCount").textContent = `${approved} 条已启用 / ${pending} 条待审核 / ${data?.total ?? state.experiences.length} 条经验`;
    const list = $("#experienceList");
    if (!state.experiences.length) {
      list.innerHTML = '<div class="loading-state">还没有经验。自动回复成功后会自动生成待审核经验。</div>';
      updateExperienceSelection();
      return;
    }
    const labels = { pending: "待审核", approved: "已启用", disabled: "已停用" };
    list.innerHTML = state.experiences.map((entry) => `<article class="knowledge-entry ${entry.status === "disabled" ? "disabled" : ""}">
      <label class="experience-select" title="选择经验"><input type="checkbox" data-experience-select="${escapeHtml(entry.id)}" ${state.selectedExperienceIds.has(entry.id) ? "checked" : ""} /></label><div class="knowledge-entry-main"><div class="knowledge-entry-title">${escapeHtml(entry.userMessage)}<span>${labels[entry.status] || entry.status}</span></div><div class="knowledge-entry-keywords">${escapeHtml(entry.source)} · 置信度 ${Math.round((entry.confidence || 0) * 100)}% · 使用 ${entry.uses || 0} 次</div><p><b>规则：</b>${escapeHtml(entry.lesson || "待补充") }<br /><b>回答：</b>${escapeHtml(entry.assistantReply)}</p></div>
      <div class="knowledge-entry-actions">${entry.status === "pending" ? `<button type="button" data-experience-approve="${escapeHtml(entry.id)}">启用</button>` : ""}${entry.status === "approved" ? `<button type="button" data-experience-reject="${escapeHtml(entry.id)}">停用</button>` : ""}<button type="button" data-experience-delete="${escapeHtml(entry.id)}">删除</button></div>
    </article>`).join("");
    list.querySelectorAll("[data-experience-select]").forEach((checkbox) => checkbox.addEventListener("change", () => {
      if (checkbox.checked) state.selectedExperienceIds.add(checkbox.dataset.experienceSelect);
      else state.selectedExperienceIds.delete(checkbox.dataset.experienceSelect);
      updateExperienceSelection();
    }));
    list.querySelectorAll("[data-experience-approve]").forEach((button) => button.addEventListener("click", () => updateExperienceStatus(button.dataset.experienceApprove, "approve")));
    list.querySelectorAll("[data-experience-reject]").forEach((button) => button.addEventListener("click", () => updateExperienceStatus(button.dataset.experienceReject, "reject")));
    list.querySelectorAll("[data-experience-delete]").forEach((button) => button.addEventListener("click", () => deleteExperience(button.dataset.experienceDelete)));
    updateExperienceSelection();
  }

  function updateExperienceSelection() {
    const total = state.experiences.length;
    const selected = state.selectedExperienceIds.size;
    const selectAll = $("#experienceSelectAll");
    const deleteButton = $("#deleteSelectedExperiences");
    const selectedCount = $("#selectedExperienceCount");
    if (selectAll) {
      selectAll.checked = total > 0 && selected === total;
      selectAll.indeterminate = selected > 0 && selected < total;
      selectAll.disabled = total === 0;
    }
    if (deleteButton) deleteButton.disabled = selected === 0;
    if (selectedCount) selectedCount.textContent = String(selected);
  }

  function toggleAllExperiences(event) {
    if (event.target.checked) state.experiences.forEach((entry) => state.selectedExperienceIds.add(entry.id));
    else state.selectedExperienceIds.clear();
    renderExperiences({ entries: state.experiences, total: state.experiences.length });
  }

  async function loadExperiences() {
    try {
      const response = await fetch("/api/experiences?limit=200", { cache: "no-store" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "经验库读取失败");
      renderExperiences(data);
    } catch (error) { $("#experienceList").innerHTML = `<div class="loading-state">${escapeHtml(error.message)}</div>`; }
  }

  async function saveExperience(event) {
    event.preventDefault();
    const status = $("#experienceSaveStatus");
    status.textContent = "保存中...";
    try {
      const response = await fetch("/api/experiences", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ userMessage: $("#experienceUserMessage").value, lesson: $("#experienceLesson").value, assistantReply: $("#experienceReply").value }) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "经验保存失败");
      renderExperiences(data);
      event.target.reset();
      status.textContent = "已提交待审核";
      showToast("经验已提交，审核通过后才会影响回答");
    } catch (error) { status.textContent = error.message; showToast(error.message); }
  }

  async function updateExperienceStatus(id, action) {
    try {
      const response = await fetch(`/api/experiences/${encodeURIComponent(id)}/${action}`, { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "经验状态更新失败");
      await loadExperiences();
      showToast(action === "approve" ? "经验已启用" : "经验已停用");
    } catch (error) { showToast(error.message); }
  }

  async function deleteExperience(id) {
    if (!window.confirm("确定删除这条经验吗？")) return;
    try {
      const response = await fetch(`/api/experiences?id=${encodeURIComponent(id)}`, { method: "DELETE" });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "经验删除失败");
      state.selectedExperienceIds.delete(id);
      renderExperiences(data); showToast("经验已删除");
    } catch (error) { showToast(error.message); }
  }

  async function deleteSelectedExperiences() {
    const ids = [...state.selectedExperienceIds];
    if (!ids.length) return;
    if (!window.confirm(`确定删除选中的 ${ids.length} 条经验吗？`)) return;
    try {
      const response = await fetch("/api/experiences", { method: "DELETE", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ ids }) });
      const data = await response.json();
      if (!response.ok || !data.ok) throw new Error(data.error || "经验批量删除失败");
      state.selectedExperienceIds.clear();
      renderExperiences(data);
      showToast(`已删除 ${ids.length} 条经验`);
    } catch (error) { showToast(error.message); }
  }

  $("#experienceForm").addEventListener("submit", saveExperience);
  $("#experienceSelectAll").addEventListener("change", toggleAllExperiences);
  $("#deleteSelectedExperiences").addEventListener("click", deleteSelectedExperiences);
  return { refresh: loadExperiences, poll: false };
}
