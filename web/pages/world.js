const DIMENSIONS = { "minecraft:overworld": "主世界", "minecraft:the_nether": "下界", "minecraft:the_end": "末地" };
const DIRECTIONS = ["北", "东北", "东", "东南", "南", "西南", "西", "西北"];
const RADAR_RANGE = 9;

function formatNumber(value) {
  return Number.isFinite(value) ? String(Math.round(value * 10) / 10) : "—";
}

function shortId(id) {
  return String(id || "").replace(/^minecraft:/u, "").replaceAll("_", " ");
}

function element(tag, className, text = "") {
  const node = document.createElement(tag);
  node.className = className;
  node.textContent = text;
  return node;
}

function hasPosition(position) {
  return Boolean(position && [position.x, position.y, position.z].every(Number.isFinite));
}

function blockTone(id) {
  if (!id || id.endsWith(":air") || id.endsWith("_air")) return "air";
  if (/water|ice/u.test(id)) return "water";
  if (/lava|fire/u.test(id)) return "lava";
  if (/grass|moss|leaves|sapling/u.test(id)) return "plant";
  if (/dirt|sand|gravel|log|plank/u.test(id)) return "earth";
  return "solid";
}

export function createPage(root, { state }) {
  const $ = (selector) => root.querySelector(selector);
  let revision = 0;
  let activeWindowId;
  let environment;

  function renderVitals(data) {
    $("#worldPlayer").textContent = data.player || "当前玩家";
    $("#worldDimension").textContent = Object.hasOwn(DIMENSIONS, data.dimension) ? DIMENSIONS[data.dimension] : data.dimension || "—";
    $("#worldDimension").title = data.dimension || "";
    $("#worldGround").textContent = typeof data.onGround === "boolean" ? data.onGround ? "在地面" : "未接触地面" : "—";
    $("#worldCoordinates").replaceChildren(...["x", "y", "z"].map((axis) =>
      element("span", "world-coordinate", axis.toUpperCase() + " " + formatNumber(data.position?.[axis]))));
    const heading = Number.isFinite(data.yaw) ? ((data.yaw + 180) % 360 + 360) % 360 : null;
    $("#worldFacing").textContent = heading === null ? "朝向 —" : "朝向 " + DIRECTIONS[Math.round(heading / 45) % 8] + " · 俯仰 " + formatNumber(data.pitch) + "°";
    $("#worldRadarPlayer").style.transform = "translate(-50%, -50%) rotate(" + (heading ?? 0) + "deg)";
    for (const [id, value] of [["Health", data.health], ["Food", data.food]]) {
      const meter = $("#world" + id);
      meter.hidden = !Number.isFinite(value);
      meter.max = Math.max(20, Number.isFinite(value) ? value : 0);
      meter.value = Number.isFinite(value) ? value : 0;
      $("#world" + id + "Value").textContent = formatNumber(value);
    }
    $("#worldSaturation").textContent = "饱和度 " + formatNumber(data.saturation);
    $("#worldVitals").hidden = false;
  }

  function renderEntities(data) {
    const entities = Array.isArray(data.nearbyEntities) ? [...data.nearbyEntities] : [];
    entities.sort((left, right) => (left.distance ?? Infinity) - (right.distance ?? Infinity));
    $("#worldEntityCount").textContent = Array.isArray(data.nearbyEntities) ? entities.length + " 个实体" : "—";
    const markers = [];
    const rows = entities.map((entity) => {
      const kind = entity.itemId ? "loot" : entity.type === "minecraft:player" ? "player" : "entity";
      const name = entity.name || shortId(entity.itemId || entity.type) || "未知实体";
      const label = entity.itemId && Number.isFinite(entity.count) ? name + " ×" + entity.count : name;
      const row = element("li", "world-entity");
      const distance = Number.isFinite(entity.distance) ? formatNumber(entity.distance) + " 格" : "—";
      row.append(element("span", "world-entity-dot " + kind), element("span", "world-entity-name", label), element("small", "world-distance", distance));
      row.title = entity.itemId || entity.type || "";
      if (hasPosition(data.position) && hasPosition(entity)) {
        const east = entity.x - data.position.x;
        const south = entity.z - data.position.z;
        if (Math.abs(east) <= RADAR_RANGE && Math.abs(south) <= RADAR_RANGE) {
          const marker = element("span", "world-entity-dot world-marker " + kind);
          marker.style.left = (50 + east * 45 / RADAR_RANGE) + "%";
          marker.style.top = (50 + south * 45 / RADAR_RANGE) + "%";
          marker.title = label + " · " + distance;
          markers.push(marker);
        }
      }
      return row;
    });
    $("#worldRadarMarkers").replaceChildren(...markers);
    $("#worldEntities").replaceChildren(...(rows.length ? rows : [element("li", "world-empty", Array.isArray(data.nearbyEntities) ? "附近无实体" : "暂无实体数据")]));
    $("#worldSurroundings").hidden = false;
  }

  function renderBlocks() {
    const position = environment?.position;
    $("#worldTerrain").hidden = !hasPosition(position) || !Array.isArray(environment?.nearbyBlocks);
    if ($("#worldTerrain").hidden) return;
    const centerX = Math.floor(position.x);
    const centerZ = Math.floor(position.z);
    const height = Math.floor(position.y) + Number($("#worldBlockLayer").value);
    const blocks = new Map(environment.nearbyBlocks.filter((block) => block.y === height).map((block) => [block.x + "," + block.z, block.blockId]));
    const cells = Array.from({ length: 9 }, (_, index) => {
      const x = centerX + index % 3 - 1;
      const z = centerZ + Math.floor(index / 3) - 1;
      const id = blocks.get(x + "," + z);
      const name = id === "minecraft:air" ? "空气" : shortId(id) || "—";
      const cell = element("div", "world-block " + blockTone(id), name);
      if (index === 4) cell.classList.add("world-block-center");
      cell.title = (id || "暂无数据") + " · " + [x, height, z].join(", ");
      return cell;
    });
    $("#worldBlocks").replaceChildren(...cells);
  }

  function renderEnvironment(data) {
    environment = data;
    renderVitals(data);
    renderEntities(data);
    renderBlocks();
  }

  function renderInventory(data) {
    const items = Array.isArray(data.items) ? data.items : [];
    const bySlot = new Map(items.filter((item) => Number.isInteger(item.slot) && item.slot >= 0).map((item) => [item.slot, item]));
    const reportedSlots = Number.isInteger(data.slotCount) ? Math.min(128, data.slotCount) : 36;
    const slotCount = Math.max(9, reportedSlots, ...[...bySlot.keys()].filter((slot) => slot < 128).map((slot) => slot + 1));
    const inventory = $("#worldInventory");
    const sections = [["快捷栏", 0, 9], ["主背包", 9, Math.min(36, slotCount)], ["额外槽位", 36, slotCount]];
    inventory.replaceChildren(...sections.filter(([, start, end]) => start < end).map(([label, start, end]) => {
      const section = element("section", "world-slot-section");
      const slots = element("div", "world-slots");
      for (let slot = start; slot < end; slot++) {
        const item = bySlot.get(slot);
        const selected = item?.selected || data.selectedSlot === slot;
        const cell = element("div", "world-slot");
        if (selected) cell.classList.add("world-slot-selected");
        const name = item ? item.name || shortId(item.itemId) || "物品" : "";
        const durability = item?.maxDamage > 0 && Number.isFinite(item.damage) ? Math.max(0, item.maxDamage - item.damage) : null;
        cell.title = ["槽位 " + (slot + 1), selected ? "当前选中" : "", name || "空", item?.itemId, item ? "数量 " + item.count : "", durability === null ? "" : "耐久 " + durability + "/" + item.maxDamage].filter(Boolean).join(" · ");
        cell.append(element("small", "world-slot-number", String(slot + 1)));
        if (item) {
          cell.classList.add("world-slot-filled");
          cell.append(element("span", "world-slot-name", name), element("b", "world-slot-count", "×" + item.count));
          if (durability !== null) {
            const meter = element("meter", "world-durability");
            meter.max = item.maxDamage;
            meter.value = durability;
            meter.setAttribute("aria-label", "耐久");
            cell.append(meter);
          }
        }
        slots.append(cell);
      }
      section.append(element("h4", "world-slot-label", label), slots);
      return section;
    }));
    $("#worldInventorySummary").textContent = bySlot.size + " / " + slotCount + " 槽已用";
    inventory.hidden = false;
  }

  const panels = [
    { field: "environment", status: "#worldEnvironmentStatus", content: ["#worldVitals", "#worldSurroundings", "#worldTerrain"], render: renderEnvironment },
    { field: "inventory", status: "#worldInventoryStatus", content: ["#worldInventory"], render: renderInventory },
  ];

  function clearPanel(panel, message) {
    panel.content.forEach((selector) => { $(selector).hidden = true; });
    $("#" + panel.field + "Data").textContent = message;
    if (panel.field === "environment") {
      environment = undefined;
      $("#worldPlayer").textContent = "等待 Minecraft 状态";
    } else $("#worldInventorySummary").textContent = "—";
  }

  $("#worldBlockLayer").addEventListener("change", renderBlocks);

  return {
    async refresh() {
      const version = ++revision;
      const windowId = state.selectedWindowId;
      if (!windowId || windowId !== activeWindowId) {
        const message = windowId ? "正在读取…" : "请先连接并选择 Minecraft 窗口";
        for (const panel of panels) {
          clearPanel(panel, message);
          $(panel.status).textContent = message;
        }
      }
      activeWindowId = windowId;
      if (!windowId) return;

      const updatedAt = new Intl.DateTimeFormat("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });
      await Promise.all(panels.map(async (panel) => {
        const isCurrent = () => version === revision && windowId === state.selectedWindowId;
        try {
          const response = await fetch("/api/skills/minecraft_" + panel.field + "?windowId=" + encodeURIComponent(windowId), { cache: "no-store" });
          const data = await response.json();
          if (!response.ok || !data.ok) throw new Error(data.error || "状态读取失败");
          const snapshot = data[panel.field];
          if (!snapshot || typeof snapshot !== "object") throw new Error("暂无状态数据");
          if (!isCurrent()) return;
          panel.render(snapshot);
          $("#" + panel.field + "Data").textContent = JSON.stringify(snapshot, null, 2);
          $(panel.status).textContent = "更新于 " + updatedAt.format(new Date());
        } catch (error) {
          if (!isCurrent()) return;
          const message = "读取失败：" + error.message;
          clearPanel(panel, message);
          $(panel.status).textContent = message;
        }
      }));
    },
  };
}
