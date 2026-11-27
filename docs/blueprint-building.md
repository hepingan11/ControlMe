# Litematic 蓝图建造

后端蓝图目录由 `CONTROLME_BLUEPRINT_DIR` 指定，未设置时为项目目录下的 `data/blueprints`。也可以用 `CONTROLME_BLUEPRINT_DIRS` 配置多个目录，Windows 用分号分隔、Linux/macOS 用冒号分隔。选定 Minecraft 窗口后，后端也会查找这个实例的 `schematics`。`minecraft_blueprints` 返回根目录及其子目录中的蓝图相对路径。指定 `fileName` 可按文件名查找，遇到同名蓝图时用含子目录的路径区分。

打印已放置的投影时，先用 `minecraft_litematica_placements` 查询，选中项的 `schematicPath` 对应其在当前实例 `schematics` 下的原文件。调用建造工具时将它作为 `name`，并附上 `placementId`、原点和维度。后端会复核投影与文件，当前支持整体无旋转、无镜像且子区域没有改动的投影。

```powershell
$env:CONTROLME_BLUEPRINT_DIR = 'F:\Minecraft\schematics'
node ControlMe-dashboard.mjs
```

如果蓝图放在 Minecraft 的 schematics 目录，可以直接指向该目录，不需要复制到项目中：

```powershell
$env:CONTROLME_BLUEPRINT_DIR = 'G:\Game\你的实例\.minecraft\schematics'
node ControlMe-dashboard.mjs
```

聊天中可以说“在我这里建这栋房子”，模型会先读取观察结果，再调用 `minecraft_build_blueprint`。也可以直接调用后端接口：

```http
POST http://127.0.0.1:3210/api/skills/minecraft_build_blueprint
Content-Type: application/json

{
  "windowId": "<Minecraft 窗口 ID>",
  "name": "japanese_cottage.litematic",
  "origin": {"x": 100, "y": 64, "z": -20},
  "rotation": 0,
  "dimension": "minecraft:overworld"
}
```

蓝图施工默认使用背包现有材料。施工时逐个检查目标位置，跳过缺少材料或支撑的方块，并在有新进展时复查跳过的位置。剩余目标暂时无法施工时，任务暂停并返回完成数量、缺料清单以及等待支撑的数量。补齐材料后可以续跑，已符合蓝图的方块会跳过。明确传入 `allowPartial: false` 可要求开工前备齐材料。只有明确传入 `allowBreaking: true` 才允许清除障碍。

查询和停止使用 `minecraft_build_status`、`minecraft_build_stop`，或通用的 `POST /api/tasks`。任务中断后可以通过 `minecraft_tasks` 的 `resume` 重新加载蓝图并跳过已经完成的方块。

施工计划一次发送到 Mod，由 Mod 内部 tick 队列执行。每个目标携带完整 `blockState`。Mod 用原版放置规则预测点击面、落点和视角会产生的方块状态，先同步视角再执行放置。楼梯先核对朝向、半部等属性，等同轮施工结束后再读回转角。部分施工暂停时，`awaitingState` 包含仍有属性差异的同类方块和待形成的楼梯转角。

高处施工会寻找能安全到达的放置站位，也会检查能否在站位上搭设临时垫块。Mod 使用背包内可回收的材料，逐层升高，单次最多四层。在同一垫脚站位，Mod 会逐块放置交互距离内可施工的蓝图方块，每放一块就复查周围目标。搜索范围最多五格，受玩家实际交互距离限制。垫块避开蓝图目标格，在当前站位没有可继续放置的方块后逐层回收。

单机创造模式下，背包有对应方块时，投影可以自动在没有相邻支撑的空气格放置石头、玻璃等可悬空的方块。本地服务器校验目标位置和方块状态，客户端读回后更新进度。沙子、火把等仍需要原版规定的支撑。

联机打印遇到没有可用相邻面的空气格时，会尝试用普通方块交互直接放置在目标格。该操作检查视线、交互距离、材料和目标方块状态，服务器接受后才计入进度。若服务器未确认浮空放置，允许部分施工的任务会继续打印可用普通方式放置的方块，并报告剩余目标。
