const endpoint = "/api/parameters";

export function createPage(root) {
  const form = root.querySelector("#scanRangeForm");
  const horizontal = form.querySelector('[name="radius"]');
  const vertical = form.querySelector('[name="verticalRadius"]');
  const throughWall = form.querySelector('[name="allowThroughWallMining"]');
  const directMining = form.querySelector('[name="directOreMining"]');
  const oreMaxBlocksInput = form.querySelector('[name="oreMaxBlocks"]');
  const save = form.querySelector('[type="submit"]');
  const status = root.querySelector("#scanRangeStatus");
  let loaded = false;
  let busy = false;
  let dirty = false;

  function updateControls() {
    horizontal.disabled = vertical.disabled = throughWall.disabled = directMining.disabled = oreMaxBlocksInput.disabled = save.disabled = !loaded || busy;
  }

  async function request(options) {
    const response = await fetch(endpoint, options);
    const data = await response.json();
    if (!response.ok || !data.ok) throw new Error(data.error || "无法读取参数");
    return data;
  }

  function render({ range, limits, allowThroughWallMining, directOreMining, oreMaxBlocks, oreMaxBlocksLimit }) {
    horizontal.value = String(range.radius);
    vertical.value = String(range.verticalRadius);
    throughWall.checked = allowThroughWallMining === true;
    directMining.checked = directOreMining === true;
    oreMaxBlocksInput.value = String(oreMaxBlocks);
    oreMaxBlocksInput.setAttribute("max", String(oreMaxBlocksLimit));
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
  directMining.addEventListener("change", markDirty);
  oreMaxBlocksInput.addEventListener("input", markDirty);
  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (!loaded || busy) return;
    if (oreMaxBlocksInput.value.trim() === "") {
      status.textContent = "请输入最大挖掘方块数";
      return;
    }
    const values = {
      range: { radius: Number(horizontal.value), verticalRadius: Number(vertical.value) },
      allowThroughWallMining: throughWall.checked,
      directOreMining: directMining.checked,
      oreMaxBlocks: Number(oreMaxBlocksInput.value),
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
