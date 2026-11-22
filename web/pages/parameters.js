const endpoint = "/api/parameters";

export function createPage(root) {
  const form = root.querySelector("#scanRangeForm");
  const horizontal = form.querySelector('[name="radius"]');
  const vertical = form.querySelector('[name="verticalRadius"]');
  const throughWall = form.querySelector('[name="allowThroughWallMining"]');
  const save = form.querySelector('[type="submit"]');
  const status = root.querySelector("#scanRangeStatus");
  let loaded = false;
  let busy = false;
  let dirty = false;

  function updateControls() {
    horizontal.disabled = vertical.disabled = throughWall.disabled = save.disabled = !loaded || busy;
  }

  async function request(options) {
    const response = await fetch(endpoint, options);
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "无法读取参数");
    return data;
  }

  function render({ range, limits, allowThroughWallMining }) {
    horizontal.value = String(range.radius);
    vertical.value = String(range.verticalRadius);
    throughWall.checked = allowThroughWallMining === true;
    horizontal.setAttribute("max", String(limits.radius));
    vertical.setAttribute("max", String(limits.verticalRadius));
    root.querySelector("#scanHorizontalLimit").textContent = "X、Z 轴各向两侧扩展 1–" + limits.radius + " 格。";
    root.querySelector("#scanVerticalLimit").textContent = "Y 轴向上、向下各扩展 1–" + limits.verticalRadius + " 格。";
  }

  function markDirty() {
    dirty = true;
    status.textContent = "有未保存的更改";
  }

  horizontal.addEventListener("input", markDirty);
  vertical.addEventListener("input", markDirty);
  throughWall.addEventListener("change", markDirty);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loaded || busy) return;
    const values = {
      range: { radius: Number(horizontal.value), verticalRadius: Number(vertical.value) },
      allowThroughWallMining: throughWall.checked,
    };
    busy = true;
    updateControls();
    status.textContent = "正在保存…";
    try {
      const data = await request({
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(values),
      });
      render(data);
      dirty = false;
      status.textContent = "参数已保存";
    } catch (error) {
      status.textContent = error.message;
    } finally {
      busy = false;
      updateControls();
    }
  });

  return {
    poll: false,
    async refresh() {
      if (dirty || busy) return;
      busy = true;
      updateControls();
      try {
        render(await request({ cache: "no-store" }));
        loaded = true;
        status.textContent = "";
      } catch (error) {
        status.textContent = error.message;
      } finally {
        busy = false;
        updateControls();
      }
    },
  };
}
