package com.controlme.mod;

import com.google.gson.JsonArray;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.logging.LogUtils;
import net.fabricmc.api.ClientModInitializer;
import net.fabricmc.loader.api.FabricLoader;
import net.fabricmc.fabric.api.client.rendering.v1.hud.HudElementRegistry;
import net.fabricmc.fabric.api.client.rendering.v1.hud.VanillaHudElements;
import net.minecraft.SharedConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.inventory.AbstractContainerScreen;
import net.minecraft.client.gui.screens.inventory.InventoryScreen;
import net.minecraft.commands.arguments.blocks.BlockStateParser;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.core.registries.Registries;
import net.minecraft.resources.Identifier;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.entity.item.ItemEntity;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.Vec3;
import net.minecraft.core.Direction;
import net.minecraft.tags.BlockTags;
import net.minecraft.world.level.block.FallingBlock;
import net.minecraft.world.level.block.StairBlock;
import net.minecraft.world.item.BlockItem;
import net.minecraft.world.item.Item;
import com.controlme.mod.mixin.BlockItemPlacementAccessor;
import com.controlme.mod.mixin.BlockPredictionAccessor;
import com.controlme.mod.mixin.ClientLevelPredictionAccessor;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.context.BlockPlaceContext;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.level.BlockGetter;
import net.minecraft.world.level.block.Block;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.level.LevelReader;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.level.block.state.properties.BlockStateProperties;
import net.minecraft.world.level.storage.LevelResource;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.shapes.Shapes;
import net.minecraft.world.phys.shapes.VoxelShape;
import net.minecraft.world.phys.shapes.CollisionContext;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.network.protocol.game.ServerboundMovePlayerPacket;
import org.slf4j.Logger;

import com.sun.net.httpserver.Headers;
import com.sun.net.httpserver.HttpExchange;
import com.sun.net.httpserver.HttpHandler;
import com.sun.net.httpserver.HttpServer;

import java.io.IOException;
import java.io.InputStream;
import java.lang.reflect.InvocationTargetException;
import java.net.InetSocketAddress;
import java.nio.charset.StandardCharsets;
import java.nio.file.AtomicMoveNotSupportedException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardCopyOption;
import java.security.SecureRandom;
import java.time.Instant;
import java.util.HexFormat;
import java.util.HashSet;
import java.util.Locale;
import java.util.Set;
import java.util.List;
import java.util.ArrayList;
import java.util.ArrayDeque;
import java.util.BitSet;
import java.util.HashMap;
import java.util.Map;
import java.util.Comparator;
import java.util.UUID;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.concurrent.atomic.AtomicInteger;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;

public final class ControlMeClient implements ClientModInitializer {
    private static final Logger LOGGER = LogUtils.getLogger();
    private static final int MAX_BODY_BYTES = 16 * 1024;
    private static final int MAX_AUDIO_BYTES = 4 * 1024 * 1024;
    private static final int MAX_AUDIO_SECONDS = 30;
    private static final int VOICE_SAMPLE_RATE = 48_000;
    private static final int MAX_MESSAGE_LENGTH = 256;
    private static final String LOOPBACK_HOST = "127.0.0.1";

    private Minecraft client;
    private HttpServer server;
    private Path registryFile;
    private String instanceId;
    private String token;
    private int port;
    private ScheduledExecutorService miningExecutor;
    private ScheduledFuture<?> miningTicker;
    private ScheduledExecutorService voiceExecutor;
    private final AtomicInteger queuedVoiceTasks = new AtomicInteger();
    private Object plasmoVoiceLoopback;
    private volatile String voiceTaskState = "idle";
    private volatile String voiceTaskError;
    private volatile String voiceTaskMode;
    private volatile int voiceFramesSent;
    private volatile String voiceTaskUpdatedAt;
    private MiningTask miningTask;
    private ScheduledFuture<?> followTicker;
    private ScheduledFuture<?> atomicTicker;
    private AtomicTask atomicTask;
    private ScheduledFuture<?> blueprintTicker;
    private BlueprintTask blueprintTask;
    private ScheduledFuture<?> moveTicker;
    private MoveTask moveTask;
    private CraftingController crafting;
    private CombatController combat;
    private AutoEatController autoEat;
    private static ControlMeClient gameHooks;
    private FollowTask followTask;
    private boolean followIgnoreSafetyDefault;
    private static final double PLAYER_SCAN_RADIUS = 32.0;
    private static final Set<String> FOLLOW_HAZARDS = Set.of("minecraft:fire", "minecraft:soul_fire", "minecraft:magma_block", "minecraft:cactus",
        "minecraft:campfire", "minecraft:soul_campfire", "minecraft:powder_snow", "minecraft:sweet_berry_bush", "minecraft:wither_rose");

    @Override
    public void onInitializeClient() {
        client = Minecraft.getInstance();
        try {
            startApi();
            HudElementRegistry.attachElementAfter(VanillaHudElements.BOSS_BAR,
                Identifier.fromNamespaceAndPath("controlme", "activity"),
                (graphics, ticks) -> ActivityHud.render(graphics, client.font, controlledHudStatus()));
            Runtime.getRuntime().addShutdownHook(new Thread(this::stopApi, "controlme-api-shutdown"));
            LOGGER.info("ControlMe local API started on {}:{}", LOOPBACK_HOST, port);
        } catch (Exception error) {
            LOGGER.error("ControlMe local API failed to start", error);
        }
    }

    private void startApi() throws IOException {
        instanceId = Long.toString(ProcessHandle.current().pid());
        token = randomToken();
        int requestedPort = configuredPort();
        server = HttpServer.create(new InetSocketAddress(LOOPBACK_HOST, requestedPort), 0);
        server.createContext("/health", exchange -> withAuth(exchange, this::handleHealth));
        server.createContext("/state", exchange -> withAuth(exchange, this::handleState));
        server.createContext("/inventory", exchange -> withAuth(exchange, this::handleInventory));
        server.createContext("/environment", exchange -> withAuth(exchange, this::handleEnvironment));
        server.createContext("/blocks/scan", exchange -> withAuth(exchange, this::handleBlockScan));
        server.createContext("/blocks/inspect", exchange -> withAuth(exchange, this::handleBlockInspect));
        server.createContext("/ore/quote", exchange -> withAuth(exchange, this::handleOreQuote));
        server.createContext("/blocks/break", exchange -> withAuth(exchange, this::handleBlockBreak));
        server.createContext("/blocks/place", exchange -> withAuth(exchange, this::handleBlockPlace));
        server.createContext("/blocks/status", exchange -> withAuth(exchange, e -> followRequest(e, "GET", this::atomicStatusResponse)));
        server.createContext("/blocks/stop", exchange -> withAuth(exchange, e -> handleOperationStop(e, false)));
        server.createContext("/blueprint/start", exchange -> withAuth(exchange, this::handleBlueprintStart));
        server.createContext("/blueprint/status", exchange -> withAuth(exchange, e -> followRequest(e, "GET", this::blueprintStatusResponse)));
        server.createContext("/blueprint/stop", exchange -> withAuth(exchange, this::handleBlueprintStop));
        server.createContext("/litematica/placements", exchange -> withAuth(exchange, e -> followRequest(e, "GET", this::litematicaPlacementsResponse)));
        server.createContext("/move/start", exchange -> withAuth(exchange, this::handleMoveStart));
        server.createContext("/move/status", exchange -> withAuth(exchange, e -> followRequest(e, "GET", this::moveStatusResponse)));
        server.createContext("/move/stop", exchange -> withAuth(exchange, e -> handleOperationStop(e, true)));
        server.createContext("/craft/recipes", exchange -> withAuth(exchange, e -> handleCraftRequest(e, "recipes")));
        server.createContext("/craft/start", exchange -> withAuth(exchange, e -> handleCraftRequest(e, "start")));
        server.createContext("/craft/status", exchange -> withAuth(exchange, e -> followRequest(e, "GET", crafting::status)));
        server.createContext("/craft/stop", exchange -> withAuth(exchange, e -> handleCraftRequest(e, "stop")));
        server.createContext("/combat/targets", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "targets")));
        server.createContext("/combat/start", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "start")));
        server.createContext("/combat/status", exchange -> withAuth(exchange, e -> followRequest(e, "GET", combat::status)));
        server.createContext("/combat/stop", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "stop")));
        server.createContext("/combat/defense", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "defense")));
        server.createContext("/combat/duel/chat", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "duel-chat")));
        server.createContext("/combat/duel/outgoing", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "duel-outgoing")));
        server.createContext("/combat/duel/local", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "duel-local")));
        server.createContext("/combat/duel/start", exchange -> withAuth(exchange, e -> handleCombatRequest(e, "duel-start")));
        server.createContext("/mining/start", exchange -> withAuth(exchange, this::handleMiningStart));
        server.createContext("/mining/status", exchange -> withAuth(exchange, this::handleMiningStatus));
        server.createContext("/mining/stop", exchange -> withAuth(exchange, this::handleMiningStop));
        server.createContext("/players", exchange -> withAuth(exchange, this::handlePlayers));
        server.createContext("/follow/start", exchange -> withAuth(exchange, this::handleFollowStart));
        server.createContext("/follow/status", exchange -> withAuth(exchange, this::handleFollowStatus));
        server.createContext("/follow/stop", exchange -> withAuth(exchange, this::handleFollowStop));
        server.createContext("/follow/safety", exchange -> withAuth(exchange, this::handleFollowSafety));
        server.createContext("/chat", exchange -> withAuth(exchange, this::handleChat));
        server.createContext("/command", exchange -> withAuth(exchange, this::handleCommand));
        server.createContext("/voice", exchange -> withAuth(exchange, this::handleVoice));
        server.setExecutor(Executors.newCachedThreadPool(runnable -> {
            Thread thread = new Thread(runnable, "controlme-api");
            thread.setDaemon(true);
            return thread;
        }));
        miningExecutor = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "controlme-mining");
            thread.setDaemon(true);
            return thread;
        });
        crafting = new CraftingController(client, miningExecutor);
        autoEat = new AutoEatController(client);
        combat = new CombatController(client, miningExecutor, () -> new FollowTerrain(false),
            (from, step) -> new FollowTerrain(false).canMove(from.x, from.y, from.z, step.centerX(), step.y(), step.centerZ()),
            this::canStartDefense, this::tickSurvival, autoEat::cancel);
        gameHooks = this;
        voiceExecutor = Executors.newSingleThreadScheduledExecutor(runnable -> {
            Thread thread = new Thread(runnable, "controlme-voice");
            thread.setDaemon(true);
            return thread;
        });
        server.start();
        port = server.getAddress().getPort();
        writeRegistry();
    }

    private int configuredPort() {
        String configured = System.getProperty("controlme.port", System.getenv("CONTROLME_MOD_PORT"));
        if (configured == null) configured = System.getProperty("minecraft.ai.port", System.getenv("MC_AI_MOD_PORT"));
        if (configured == null || configured.isBlank()) return 0;
        try {
            int value = Integer.parseInt(configured);
            return value >= 0 && value <= 65535 ? value : 0;
        } catch (NumberFormatException ignored) {
            return 0;
        }
    }

    private void writeRegistry() throws IOException {
        Path directory = Path.of(System.getProperty("user.home"), ".controlme", "windows");
        Files.createDirectories(directory);
        registryFile = directory.resolve(instanceId + ".json");
        JsonObject registry = new JsonObject();
        registry.addProperty("id", instanceId);
        registry.addProperty("host", LOOPBACK_HOST);
        registry.addProperty("port", port);
        registry.addProperty("token", token);
        registry.addProperty("title", safeTitle());
        registry.addProperty("logPath", FabricLoader.getInstance().getGameDir().resolve("logs").resolve("latest.log").toAbsolutePath().toString());
        registry.addProperty("minecraftVersion", SharedConstants.getCurrentVersion().name());
        registry.addProperty("apiVersion", 1);
        registry.addProperty("updatedAt", Instant.now().toString());
        Path temporary = registryFile.resolveSibling(registryFile.getFileName() + ".tmp");
        Files.writeString(temporary, registry.toString(), StandardCharsets.UTF_8);
        try {
            Files.move(temporary, registryFile, StandardCopyOption.REPLACE_EXISTING, StandardCopyOption.ATOMIC_MOVE);
        } catch (AtomicMoveNotSupportedException ignored) {
            Files.move(temporary, registryFile, StandardCopyOption.REPLACE_EXISTING);
        }
    }

    private void stopApi() {
        if (crafting != null) crafting.shutdown();
        if (combat != null) combat.shutdown();
        if (atomicTicker != null) atomicTicker.cancel(false);
        if (moveTicker != null) moveTicker.cancel(false);
        stopMiningTicker();
        stopFollowTicker();
        if (miningExecutor != null) miningExecutor.shutdownNow();
        if (voiceExecutor != null) voiceExecutor.shutdownNow();
        closeVoiceSource();
        if (server != null) server.stop(0);
        if (registryFile != null) {
            try { Files.deleteIfExists(registryFile); } catch (IOException error) { LOGGER.debug("Could not remove registry file", error); }
        }
    }

    private void withAuth(HttpExchange exchange, HttpHandler handler) throws IOException {
        String authorization = exchange.getRequestHeaders().getFirst("Authorization");
        if (!("Bearer " + token).equals(authorization)) {
            respond(exchange, 401, error("未授权的本地请求"));
            return;
        }
        handler.handle(exchange);
    }

    private void handleHealth(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 GET"));
            return;
        }
        JsonObject response = baseResponse();
        response.addProperty("title", safeTitle());
        response.addProperty("accountId", client.getUser().getProfileId().toString());
        response.addProperty("connected", client.player != null && client.level != null);
        response.addProperty("atomicActionsVersion", 1);
        response.addProperty("craftingVersion", 1);
        response.addProperty("blueprintVersion", 2);
        response.addProperty("semanticDuel", true);
        response.addProperty("localDuelChat", true);
        respond(exchange, 200, response);
    }

    private void handleState(HttpExchange exchange) throws IOException {
        followRequest(exchange, "GET", this::stateResponse);
    }

    private JsonObject stateResponse() {
        JsonObject response = baseResponse();
        response.addProperty("connected", client.player != null && client.level != null);
        response.addProperty("observedAt", Instant.now().toString());
        String activity = currentActivity();
        response.addProperty("activity", activity);
        response.addProperty("activityText", activityText(activity));
        var screen = ClientScreen.current(client);
        if (screen != null) response.addProperty("screen", screen.getClass().getSimpleName());
        if (client.player != null) response.addProperty("spectator", client.player.isSpectator());
        if (client.gameMode != null && client.gameMode.getPlayerMode() != null) {
            response.addProperty("gameMode", client.gameMode.getPlayerMode().getName());
        }
        if (client.player != null) {
            response.addProperty("player", client.player.getName().getString());
            response.addProperty("playerUuid", client.player.getUUID().toString());
        }
        var localServer = client.getSingleplayerServer();
        if (localServer != null) {
            String savePath = localServer.getWorldPath(LevelResource.ROOT).toAbsolutePath().normalize().toString();
            response.addProperty("localWorldId", UUID.nameUUIDFromBytes(savePath.getBytes(StandardCharsets.UTF_8)).toString());
            response.addProperty("accountId", client.getUser().getProfileId().toString());
        } else {
            var multiplayerServer = client.getCurrentServer();
            if (multiplayerServer != null) response.addProperty("serverAddress", multiplayerServer.ip);
        }
        if (client.level != null) response.addProperty("world", client.level.dimension().identifier().toString());
        if (miningTask != null) response.add("mining", miningTask.toJson());
        if (followTask != null) response.add("follow", followTask.toJson());
        if (moveTask != null) response.add("move", moveTask.toJson());
        if (atomicTask != null) response.add("action", atomicTask.toJson());
        if (blueprintTask != null) response.add("blueprint", blueprintTask.toJson());
        if (crafting != null && crafting.status().has("craft")) response.add("craft", crafting.status().get("craft"));
        JsonObject combatStatus = combat.status();
        response.add("defenseArmed", combatStatus.get("defenseArmed"));
        if (combatStatus.has("combat")) response.add("combat", combatStatus.get("combat"));
        if (combatStatus.has("duelResult")) response.add("duelResult", combatStatus.get("duelResult"));
        return response;
    }

    private String currentActivity() {
        if (client.player == null || client.level == null) return "disconnected";
        if (autoEat.isActive()) return autoEat.activity();
        if (combat.isActive()) return "combat";
        if (miningTask != null && miningTask.isActive()) return "mining";
        if (blueprintTask != null && blueprintTask.active) return "building";
        if (followTask != null && followTask.isActive()) return "following";
        if (crafting != null && crafting.isActive()) return "crafting";
        if (moveTask != null && moveTask.active) return "moving";
        if (atomicTask != null && atomicTask.active) return atomicTask.kind.equals("break") ? "breaking" : "placing";
        if (client.gameMode != null && client.gameMode.isDestroying()) return "breaking";
        if (client.player.input != null && client.player.input.hasForwardImpulse()) return "moving";
        return "idle";
    }

    private ActivityHud.Status controlledHudStatus() {
        if (client.player == null || client.level == null || !client.player.isAlive()) return null;
        if (autoEat.isActive()) return new ActivityHud.Status(autoEat.activity(), false);
        ActivityHud.Status status;
        if (moveTask != null && moveTask.active && moveTask.level == client.level) {
            status = switch (moveTask.state) {
                case "paused" -> new ActivityHud.Status("paused", true, moveTask.position);
                case "pathfinding" -> new ActivityHud.Status("pathfinding", true, moveTask.position);
                default -> new ActivityHud.Status("moving", false, moveTask.position);
            };
        } else if (miningTask != null && miningTask.isActive()) {
            status = switch (miningTask.state) {
                case "waiting_target" -> new ActivityHud.Status("waiting_for_ore", true);
                case "equipping" -> new ActivityHud.Status("equipping", false);
                case "moving" -> new ActivityHud.Status("moving", false, miningTask.currentTarget);
                default -> new ActivityHud.Status("mining", false);
            };
        } else if (blueprintTask != null && blueprintTask.active && blueprintTask.level == client.level) {
            status = new ActivityHud.Status("building", false);
        } else if (followTask != null && followTask.isActive() && followTask.level == client.level) {
            status = switch (followTask.state) {
                case "paused" -> new ActivityHud.Status("paused", true);
                case "holding" -> new ActivityHud.Status("holding", true);
                case "pathfinding" -> new ActivityHud.Status("pathfinding", true, followTask.destination);
                default -> new ActivityHud.Status("following", false, followTask.destination);
            };
        } else if (combat.isActive()) {
            status = new ActivityHud.Status("combat", false);
        } else if (crafting != null && crafting.isActive()) {
            status = new ActivityHud.Status("crafting", false);
        } else if (atomicTask != null && atomicTask.active && atomicTask.level == client.level) {
            status = new ActivityHud.Status(atomicTask.kind.equals("break") ? "breaking" : "placing", false);
        } else {
            return null;
        }
        return client.isPaused() ? new ActivityHud.Status("paused", true, status.destination()) : status;
    }

    private String activityText(String activity) {
        return switch (activity) {
            case "mining" -> "正在执行挖矿任务";
            case "following" -> followTask == null ? "正在执行跟随任务" : followTask.message;
            case "breaking" -> "正在破坏方块";
            case "moving" -> "正在移动";
            case "crafting" -> "正在执行合成任务";
            case "eating", "recovering_health" -> autoEat.message();
            case "combat" -> combat.status().getAsJsonObject("combat").get("message").getAsString();
            case "building" -> blueprintTask == null ? "正在建造" : blueprintTask.message;
            case "idle" -> "当前没有自动动作";
            default -> "Minecraft 尚未进入世界";
        };
    }

    private void handleChat(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        try {
            JsonObject body = JsonParser.parseString(readBody(exchange)).getAsJsonObject();
            String message = body.has("message") ? body.get("message").getAsString().trim() : "";
            if (message.isEmpty()) throw new IllegalArgumentException("消息不能为空");
            if (message.length() > MAX_MESSAGE_LENGTH) throw new IllegalArgumentException("消息长度不能超过 256 个字符");
            if (message.contains("\r") || message.contains("\n")) throw new IllegalArgumentException("消息不能包含换行");
            if (message.startsWith("/")) throw new IllegalArgumentException("指令必须通过后台白名单校验后使用 /command 接口提交");
            if (client.player == null || client.level == null) {
                respond(exchange, 409, error("Minecraft 尚未进入世界"));
                return;
            }

            CompletableFuture<JsonObject> result = new CompletableFuture<>();
            client.execute(() -> {
                try {
                    if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
                    client.player.connection.sendChat(message);
                    JsonObject response = baseResponse();
                    response.addProperty("sent", message);
                    result.complete(response);
                } catch (Throwable error) {
                    result.completeExceptionally(error);
                }
            });
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "请求无效" : error.getMessage()));
        }
    }

    private void handleCommand(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        try {
            JsonObject body = JsonParser.parseString(readBody(exchange)).getAsJsonObject();
            if (!body.has("command") || !body.get("command").isJsonPrimitive()
                    || !body.getAsJsonPrimitive("command").isString()) throw new IllegalArgumentException("指令必须是文本");
            String command = MinecraftCommandText.normalize(body.get("command").getAsString());
            if (client.player == null || client.level == null) {
                respond(exchange, 409, error("Minecraft 尚未进入世界"));
                return;
            }
            CompletableFuture<JsonObject> result = new CompletableFuture<>();
            client.execute(() -> {
                try {
                    if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
                    client.player.connection.sendCommand(command.substring(1));
                    JsonObject response = baseResponse();
                    response.addProperty("commandBridgeVersion", 1);
                    response.addProperty("submitted", true);
                    response.addProperty("command", command);
                    result.complete(response);
                } catch (Throwable error) {
                    result.completeExceptionally(error);
                }
            });
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("指令提交等待超时，是否已发送尚不确定，请先查看游戏结果，不要自动重试"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "指令请求无效" : error.getMessage()));
        }
    }

    /** Reports the real voice transport state; POST completes only after playback/transmission. */
    private void handleVoice(HttpExchange exchange) throws IOException {
        if ("GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            JsonObject response = baseResponse();
            response.addProperty("voiceBridgeVersion", 2);
            response.addProperty("state", voiceTaskState);
            response.addProperty("mode", voiceTaskMode);
            response.addProperty("framesSent", voiceFramesSent);
            response.addProperty("lastError", voiceTaskError);
            response.addProperty("updatedAt", voiceTaskUpdatedAt);
            try {
                var context = PlasmoVoiceBridge.prepare(plasmoVoiceClient());
                response.addProperty("microphoneReady", true);
                response.addProperty("channel", String.valueOf(PlasmoVoiceBridge.call(context.activation(), "getName")));
                response.addProperty("distance", ((Number) PlasmoVoiceBridge.call(context.activation(), "getDistance")).intValue());
                response.addProperty("captureSampleRate", context.sampleRate());
            } catch (Exception error) {
                response.addProperty("microphoneReady", false);
                response.addProperty("microphoneError", error.getMessage());
            }
            respond(exchange, 200, response);
            return;
        }
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 GET 或 POST"));
            return;
        }
        try {
            String contentType = exchange.getRequestHeaders().getFirst("Content-Type");
            if (contentType != null && !contentType.isBlank()
                    && !contentType.toLowerCase(Locale.ROOT).startsWith("audio/wav")
                    && !contentType.toLowerCase(Locale.ROOT).startsWith("audio/x-wav")
                    && !contentType.toLowerCase(Locale.ROOT).startsWith("application/octet-stream")) {
                throw new IllegalArgumentException("语音必须是 WAV 音频");
            }
            PcmAudio audio = decodeWav(readBytes(exchange, MAX_AUDIO_BYTES));
            if (audio.samples().length == 0) throw new IllegalArgumentException("语音音频为空");
            String query = exchange.getRequestURI().getQuery();
            if (query != null && !Set.of("mode=local", "mode=microphone").contains(query)) throw new IllegalArgumentException("语音播放模式无效");
            boolean microphoneMode = "mode=microphone".equals(query);
            if (microphoneMode) {
                if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
                PlasmoVoiceBridge.prepare(plasmoVoiceClient());
            }
            Object source = microphoneMode ? null : ensureVoiceSource();
            if (!queuedVoiceTasks.compareAndSet(0, 1)) {
                respond(exchange, 429, error("已有语音正在发送，请稍后重试"));
                return;
            }
            voiceTaskState = "sending";
            voiceTaskMode = microphoneMode ? "microphone" : "local";
            voiceTaskError = null;
            voiceFramesSent = 0;
            voiceTaskUpdatedAt = Instant.now().toString();
            var task = voiceExecutor.submit(() -> {
                try {
                    if (microphoneMode) voiceFramesSent = PlasmoVoiceBridge.send(PlasmoVoiceBridge.prepare(plasmoVoiceClient()), audio.samples(), VOICE_SAMPLE_RATE);
                    else playVoice(source, audio.samples());
                    voiceTaskState = "completed";
                    return true;
                } catch (Throwable error) {
                    voiceTaskState = "error";
                    voiceTaskError = error.getMessage() == null ? error.getClass().getSimpleName() : error.getMessage();
                    LOGGER.warn(microphoneMode ? "ControlMe microphone voice failed" : "ControlMe voice playback failed", error);
                    throw new IllegalStateException(voiceTaskError, error);
                } finally {
                    voiceTaskUpdatedAt = Instant.now().toString();
                    queuedVoiceTasks.decrementAndGet();
                }
            });
            try {
                task.get(MAX_AUDIO_SECONDS + 5, TimeUnit.SECONDS);
            } catch (Exception error) {
                task.cancel(true);
                throw new IllegalStateException(voiceTaskError == null ? "语音发送超时或已中断" : voiceTaskError, error);
            }
            JsonObject response = baseResponse();
            response.addProperty("voiceBridgeVersion", 2);
            response.addProperty("completed", true);
            response.addProperty("framesSent", voiceFramesSent);
            response.addProperty("mode", microphoneMode ? "microphone" : "local");
            response.addProperty("sampleRate", VOICE_SAMPLE_RATE);
            response.addProperty("durationMs", Math.round(audio.samples().length * 1000.0 / VOICE_SAMPLE_RATE));
            respond(exchange, 200, response);
        } catch (UnsupportedOperationException error) {
            respond(exchange, 503, error(error.getMessage()));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "语音请求无效" : error.getMessage()));
        }
    }

    private Object plasmoVoiceClient() throws Exception {
        Class<?> voiceClass;
        try {
            voiceClass = Class.forName("su.plo.voice.client.ModVoiceClient");
        } catch (ClassNotFoundException error) {
            throw new UnsupportedOperationException("未检测到 Plasmo Voice 语音模组", error);
        }
        Object voiceClient;
        try {
            voiceClient = voiceClass.getField("INSTANCE").get(null);
        } catch (NoSuchFieldException error) {
            throw new UnsupportedOperationException("当前 Plasmo Voice 版本不支持语音注入", error);
        }
        if (voiceClient == null) throw new UnsupportedOperationException("Plasmo Voice 尚未初始化");
        return voiceClient;
    }

    private Object ensureVoiceSource() throws Exception {
        Object existing = plasmoVoiceLoopback;
        if (existing != null && !Boolean.TRUE.equals(invoke(existing, "isClosed"))) return existing;
        CompletableFuture<Object> result = new CompletableFuture<>();
        client.execute(() -> {
            try {
                Object voiceClient = plasmoVoiceClient();
                Object sourceManager = invoke(voiceClient, "getSourceManager");
                Object source = invoke(sourceManager, "createLoopbackSource", new Class<?>[]{boolean.class}, true);
                invoke(source, "initialize", new Class<?>[]{boolean.class}, false);
                plasmoVoiceLoopback = source;
                result.complete(source);
            } catch (Throwable error) {
                if (error instanceof ClassNotFoundException || error instanceof NoSuchFieldException || error instanceof NoSuchMethodException) {
                    result.completeExceptionally(new UnsupportedOperationException("未检测到 Plasmo Voice 语音模组"));
                    return;
                }
                result.completeExceptionally(error);
            }
        });
        try {
            return result.get(5, TimeUnit.SECONDS);
        } catch (java.util.concurrent.ExecutionException error) {
            Throwable cause = error.getCause();
            if (cause instanceof UnsupportedOperationException unsupported) throw unsupported;
            if (cause instanceof Exception exception) throw exception;
            throw new IllegalStateException(cause == null ? "Plasmo Voice 初始化失败" : cause.getMessage(), cause);
        }
    }

    private void closeVoiceSource() {
        Object source = plasmoVoiceLoopback;
        plasmoVoiceLoopback = null;
        if (source == null) return;
        try { invoke(source, "close"); } catch (Throwable error) { LOGGER.debug("Could not close Plasmo Voice loopback", error); }
    }

    private void playVoice(Object source, short[] samples) throws Exception {
        java.lang.reflect.Method write = source.getClass().getMethod("write", short[].class);
        for (int offset = 0; offset < samples.length; offset += 960) {
            int length = Math.min(960, samples.length - offset);
            short[] frame = new short[length];
            System.arraycopy(samples, offset, frame, 0, length);
            write.invoke(source, (Object) frame);
            if (offset + length < samples.length) Thread.sleep(Math.max(1L, Math.round(length * 1000.0 / VOICE_SAMPLE_RATE)));
        }
    }

    private Object invoke(Object target, String method, Class<?>[] parameterTypes, Object... arguments) throws Exception {
        try {
            return target.getClass().getMethod(method, parameterTypes).invoke(target, arguments);
        } catch (InvocationTargetException error) {
            Throwable cause = error.getCause();
            if (cause instanceof Exception exception) throw exception;
            if (cause instanceof Error fatal) throw fatal;
            throw error;
        }
    }

    private Object invoke(Object target, String method) throws Exception {
        return invoke(target, method, new Class<?>[0]);
    }

    private byte[] readBytes(HttpExchange exchange, int maxBytes) throws IOException {
        try (InputStream input = exchange.getRequestBody()) {
            byte[] buffer = new byte[maxBytes + 1];
            int offset = 0;
            int read;
            while ((read = input.read(buffer, offset, buffer.length - offset)) != -1) {
                offset += read;
                if (offset > maxBytes) throw new IllegalArgumentException("音频文件不能超过 4 MB");
                if (offset == buffer.length) break;
            }
            byte[] result = new byte[offset];
            System.arraycopy(buffer, 0, result, 0, offset);
            return result;
        }
    }

    private PcmAudio decodeWav(byte[] bytes) {
        if (bytes.length < 44 || !ascii(bytes, 0, "RIFF") || !ascii(bytes, 8, "WAVE")) {
            throw new IllegalArgumentException("只支持 PCM WAV 音频");
        }
        int cursor = 12;
        int format = -1;
        int channels = -1;
        int sampleRate = -1;
        int dataOffset = -1;
        int dataLength = -1;
        while (cursor + 8 <= bytes.length) {
            String chunk = new String(bytes, cursor, 4, StandardCharsets.US_ASCII);
            long declaredSize = littleUnsignedInt(bytes, cursor + 4);
            if (declaredSize > Integer.MAX_VALUE) throw new IllegalArgumentException("WAV 区块过大");
            int size = (int) declaredSize;
            int content = cursor + 8;
            if (content > bytes.length || size > bytes.length - content) throw new IllegalArgumentException("WAV 文件损坏");
            if ("fmt ".equals(chunk) && size >= 16) {
                format = littleUnsignedShort(bytes, content);
                channels = littleUnsignedShort(bytes, content + 2);
                sampleRate = (int) littleUnsignedInt(bytes, content + 4);
                int bits = littleUnsignedShort(bytes, content + 14);
                if (format != 1 || bits != 16 || (channels != 1 && channels != 2)) {
                    throw new IllegalArgumentException("WAV 必须是 16 位单声道或双声道 PCM");
                }
            } else if ("data".equals(chunk)) {
                dataOffset = content;
                dataLength = size;
                break;
            }
            cursor = content + size + (size & 1);
        }
        if (format < 0 || dataOffset < 0 || sampleRate < 8_000 || sampleRate > 96_000) {
            throw new IllegalArgumentException("WAV 缺少有效的 PCM 音频数据");
        }
        int frameBytes = channels * 2;
        int frames = dataLength / frameBytes;
        if (frames <= 0 || frames > sampleRate * MAX_AUDIO_SECONDS) throw new IllegalArgumentException("语音时长不能超过 30 秒");
        int outputFrames = Math.max(1, (int) Math.ceil(frames * (double) VOICE_SAMPLE_RATE / sampleRate));
        short[] output = new short[outputFrames];
        for (int index = 0; index < outputFrames; index++) {
            double sourcePosition = index * (double) sampleRate / VOICE_SAMPLE_RATE;
            int first = Math.min(frames - 1, (int) sourcePosition);
            int second = Math.min(frames - 1, first + 1);
            double fraction = sourcePosition - first;
            double firstSample = frameSample(bytes, dataOffset, first, channels);
            double secondSample = frameSample(bytes, dataOffset, second, channels);
            output[index] = (short) Math.max(Short.MIN_VALUE, Math.min(Short.MAX_VALUE, Math.round(firstSample + (secondSample - firstSample) * fraction)));
        }
        return new PcmAudio(output);
    }

    private double frameSample(byte[] bytes, int offset, int frame, int channels) {
        int base = offset + frame * channels * 2;
        int left = littleSignedShort(bytes, base);
        if (channels == 1) return left;
        return (left + littleSignedShort(bytes, base + 2)) / 2.0;
    }

    private boolean ascii(byte[] bytes, int offset, String value) {
        if (offset < 0 || offset + value.length() > bytes.length) return false;
        for (int index = 0; index < value.length(); index++) if (bytes[offset + index] != (byte) value.charAt(index)) return false;
        return true;
    }

    private long littleUnsignedInt(byte[] bytes, int offset) {
        return (bytes[offset] & 0xffL) | ((bytes[offset + 1] & 0xffL) << 8)
                | ((bytes[offset + 2] & 0xffL) << 16) | ((bytes[offset + 3] & 0xffL) << 24);
    }

    private int littleUnsignedShort(byte[] bytes, int offset) {
        return (bytes[offset] & 0xff) | ((bytes[offset + 1] & 0xff) << 8);
    }

    private short littleSignedShort(byte[] bytes, int offset) {
        return (short) littleUnsignedShort(bytes, offset);
    }

    private record PcmAudio(short[] samples) {}

    private void handleInventory(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 GET"));
            return;
        }
        if (client.player == null || client.level == null) {
            respond(exchange, 409, error("Minecraft 尚未进入世界"));
            return;
        }

        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            try {
                if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
                result.complete(inventoryResponse());
            } catch (Throwable error) {
                result.completeExceptionally(error);
            }
        });
        try {
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "请求无效" : error.getMessage()));
        }
    }

    private JsonObject inventoryItemJson(int slot) {
        var inventory = client.player.getInventory();
        var stack = inventory.getItem(slot);
        JsonObject item = new JsonObject();
        item.addProperty("slot", slot);
        item.addProperty("itemId", stack.getItem().builtInRegistryHolder().getRegisteredName());
        item.addProperty("name", stack.getHoverName().getString());
        item.addProperty("count", stack.getCount());
        item.addProperty("selected", slot == inventory.getSelectedSlot());
        item.addProperty("damage", stack.getDamageValue());
        item.addProperty("maxDamage", stack.getMaxDamage());
        item.addProperty("broken", stack.isBroken());
        return item;
    }

    private JsonObject inventoryResponse() {
        if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
        var inventory = client.player.getInventory();
        JsonArray items = new JsonArray();
        for (int slot = 0; slot < inventory.getContainerSize(); slot++) {
            if (!inventory.getItem(slot).isEmpty()) items.add(inventoryItemJson(slot));
        }
        JsonObject response = baseResponse();
        response.addProperty("player", client.player.getName().getString());
        response.addProperty("selectedSlot", inventory.getSelectedSlot());
        response.addProperty("slotCount", inventory.getContainerSize());
        response.addProperty("miningToolSelection", "pickaxe_priority_v1");
        response.addProperty("miningVisibilityPolicy", true);
        response.add("items", items);
        return response;
    }

    private void handleEnvironment(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 GET"));
            return;
        }
        if (client.player == null || client.level == null) {
            respond(exchange, 409, error("Minecraft 尚未进入世界"));
            return;
        }

        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            try {
                if (client.player == null || client.level == null) throw new IllegalStateException("Minecraft 尚未进入世界");
                var player = client.player;
                var level = client.level;
                var position = player.position();
                JsonObject response = baseResponse();
                response.addProperty("player", player.getName().getString());
                response.addProperty("dimension", level.dimension().identifier().toString());
                JsonObject coordinates = new JsonObject();
                coordinates.addProperty("x", position.x());
                coordinates.addProperty("y", position.y());
                coordinates.addProperty("z", position.z());
                response.add("position", coordinates);
                response.addProperty("yaw", player.getYRot());
                response.addProperty("pitch", player.getXRot());
                response.addProperty("health", player.getHealth());
                response.addProperty("food", player.getFoodData().getFoodLevel());
                response.addProperty("saturation", player.getFoodData().getSaturationLevel());
                response.addProperty("onGround", player.onGround());

                JsonArray entities = new JsonArray();
                for (var entity : level.getEntities(player, player.getBoundingBox().inflate(8.0), candidate -> candidate != player)) {
                    if (entities.size() >= 64) break;
                    JsonObject item = new JsonObject();
                    item.addProperty("type", entity.getType().builtInRegistryHolder().getRegisteredName());
                    item.addProperty("name", entity.getName().getString());
                    item.addProperty("distance", Math.sqrt(entity.distanceToSqr(player)));
                    item.addProperty("x", entity.getX());
                    item.addProperty("y", entity.getY());
                    item.addProperty("z", entity.getZ());
                    if (entity instanceof ItemEntity itemEntity) {
                        item.addProperty("entityId", itemEntity.getId());
                        item.addProperty("itemId", itemEntity.getItem().getItem().builtInRegistryHolder().getRegisteredName());
                        item.addProperty("count", itemEntity.getItem().getCount());
                    }
                    entities.add(item);
                }
                response.add("nearbyEntities", entities);

                JsonArray blocks = new JsonArray();
                BlockPos center = BlockPos.containing(position);
                for (int y = -1; y <= 1; y++) {
                    for (int x = -1; x <= 1; x++) {
                        for (int z = -1; z <= 1; z++) {
                            BlockPos blockPos = center.offset(x, y, z);
                            var block = level.getBlockState(blockPos).getBlock();
                            JsonObject item = new JsonObject();
                            item.addProperty("x", blockPos.getX());
                            item.addProperty("y", blockPos.getY());
                            item.addProperty("z", blockPos.getZ());
                            item.addProperty("blockId", block.builtInRegistryHolder().getRegisteredName());
                            blocks.add(item);
                        }
                    }
                }
                response.add("nearbyBlocks", blocks);
                result.complete(response);
            } catch (Throwable error) {
                result.completeExceptionally(error);
            }
        });
        try {
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "请求无效" : error.getMessage()));
        }
    }

    // All player discovery, target validation and task mutations run on the game thread.
    private void followRequest(HttpExchange exchange, String method, java.util.concurrent.Callable<JsonObject> action) throws IOException {
        if (!method.equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 " + method));
            return;
        }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(action.call()); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        try { respond(exchange, 200, result.get(5, TimeUnit.SECONDS)); }
        catch (java.util.concurrent.TimeoutException failure) {
            result.cancel(false);
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception failure) {
            Throwable cause = failure.getCause() == null ? failure : failure.getCause();
            respond(exchange, 400, error(cause.getMessage() == null ? "跟随请求失败" : cause.getMessage()));
        }
    }

    private void requireFollowWorld() {
        if (client.player == null || client.level == null || client.gameMode == null) throw new IllegalStateException("Minecraft 尚未进入可操作的世界");
    }

    private JsonObject litematicaPlacementsResponse() {
        if (!LitematicaBridge.isLoaded()) throw new IllegalStateException("当前 Minecraft 窗口未加载 Litematica");
        requireFollowWorld();
        return LitematicaBridge.placements(client.level.dimension().identifier().toString());
    }

    private List<Player> nearbyPlayers() {
        requireFollowWorld();
        return client.level.players().stream()
            .filter(player -> player != client.player && player.isAlive() && !player.isSpectator()
                && player.distanceToSqr(client.player) <= PLAYER_SCAN_RADIUS * PLAYER_SCAN_RADIUS)
            .sorted(Comparator.comparingDouble((Player player) -> player.distanceToSqr(client.player))
                .thenComparing(player -> player.getUUID().toString()))
            .map(player -> (Player) player).toList();
    }

    private JsonObject nearbyPlayerJson(Player player) {
        JsonObject json = new JsonObject();
        json.addProperty("uuid", player.getUUID().toString());
        json.addProperty("name", player.getGameProfile().name());
        json.addProperty("distance", Math.sqrt(player.distanceToSqr(client.player)));
        json.addProperty("x", player.getX());
        json.addProperty("y", player.getY());
        json.addProperty("z", player.getZ());
        return json;
    }

    private void handlePlayers(HttpExchange exchange) throws IOException {
        followRequest(exchange, "GET", () -> {
            JsonObject response = baseResponse();
            response.addProperty("radius", PLAYER_SCAN_RADIUS);
            JsonArray players = new JsonArray();
            for (Player player : nearbyPlayers()) players.add(nearbyPlayerJson(player));
            response.add("players", players);
            return response;
        });
    }

    private void handleFollowStart(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final FollowPlan plan;
        try { plan = parseFollowPlan(JsonParser.parseString(readBody(exchange)).getAsJsonObject()); }
        catch (Exception failure) { respond(exchange, 400, error(failure.getMessage() == null ? "跟随参数无效" : failure.getMessage())); return; }
        followRequest(exchange, "POST", () -> {
            requireFollowWorld();
            requireNoAtomicTask();
            if (miningTask != null && miningTask.isActive()) throw new IllegalStateException("正在挖矿，请先停止挖矿再开始跟随");
            if (followTask != null && followTask.isActive()) throw new IllegalStateException("已有跟随任务，请先停止后再选择玩家");
            String unsafe = followSafetyReason();
            if (unsafe != null) throw new IllegalStateException(unsafe);
            Player chosen = nearbyPlayers().stream()
                .filter(player -> (plan.targetUuid == null || player.getUUID().equals(plan.targetUuid))
                    && (plan.targetName == null || player.getGameProfile().name().equalsIgnoreCase(plan.targetName)))
                .findFirst().orElseThrow(() -> new IllegalStateException("32 格内没有符合条件的其他玩家"));
            stopFollowTicker();
            followTask = new FollowTask(plan, chosen, client.level, client.player.position());
            followTask.ignoreSafety = plan.ignoreSafety() || followIgnoreSafetyDefault;
            tickFollowing();
            if (followTask.isActive()) {
                FollowTask scheduledTask = followTask;
                AtomicBoolean pending = new AtomicBoolean();
                followTicker = miningExecutor.scheduleAtFixedRate(() -> {
                    // Do not accumulate movement callbacks while the client thread is paused or busy.
                    if (!pending.compareAndSet(false, true)) return;
                    client.execute(() -> {
                        try { if (followTask == scheduledTask) tickFollowing(); }
                        finally { pending.set(false); }
                    });
                }, 100, 100, TimeUnit.MILLISECONDS);
            }
            return followStatusResponse();
        });
    }

    private void handleFollowStatus(HttpExchange exchange) throws IOException {
        followRequest(exchange, "GET", this::followStatusResponse);
    }

    private void handleFollowStop(HttpExchange exchange) throws IOException {
        followRequest(exchange, "POST", () -> {
            if (followTask != null && followTask.isActive()) followTask.finish("stopped", "已停止跟随");
            stopFollowTicker();
            return followStatusResponse();
        });
    }

    private FollowPlan parseFollowPlan(JsonObject body) {
        UUID targetUuid = null;
        String targetName = null;
        if (body.has("targetUuid")) {
            var value = body.get("targetUuid");
            if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()
                || !value.getAsString().matches("(?i)[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}")) throw new IllegalArgumentException("玩家 UUID 无效");
            targetUuid = UUID.fromString(value.getAsString());
        }
        if (body.has("targetName")) {
            var value = body.get("targetName");
            if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()
                || !value.getAsString().matches("[\\p{L}\\p{N}_.-]{1,64}")) throw new IllegalArgumentException("玩家名称无效");
            targetName = value.getAsString();
        }
        for (String field : List.of("followDistance", "maxMinutes")) {
            if (body.has(field) && (!body.get(field).isJsonPrimitive() || !body.getAsJsonPrimitive(field).isNumber())) throw new IllegalArgumentException(field + " 必须是数字");
        }
        boolean ignoreSafety = false;
        if (body.has("ignoreSafety")) {
            if (!body.get("ignoreSafety").isJsonPrimitive() || !body.getAsJsonPrimitive("ignoreSafety").isBoolean()) throw new IllegalArgumentException("ignoreSafety 必须是布尔值");
            ignoreSafety = body.get("ignoreSafety").getAsBoolean();
        }
        return new FollowPlan(targetUuid, targetName, numberField(body, "followDistance", 2, 6, 3), numberField(body, "maxMinutes", 0.01, 30, 10), ignoreSafety);
    }

    private void handleFollowSafety(HttpExchange exchange) throws IOException {
        final boolean ignoreSafety;
        try {
            JsonObject body = JsonParser.parseString(readBody(exchange)).getAsJsonObject();
            if (!body.has("ignoreSafety") || !body.get("ignoreSafety").isJsonPrimitive() || !body.getAsJsonPrimitive("ignoreSafety").isBoolean()) {
                throw new IllegalArgumentException("ignoreSafety 必须是布尔值");
            }
            ignoreSafety = body.get("ignoreSafety").getAsBoolean();
        } catch (Exception failure) {
            respond(exchange, 400, error(failure.getMessage() == null ? "安全模式参数无效" : failure.getMessage()));
            return;
        }
        followRequest(exchange, "POST", () -> {
            followIgnoreSafetyDefault = ignoreSafety;
            if (followTask == null) return followStatusResponse();
            followTask.ignoreSafety = ignoreSafety;
            followTask.waypoints.clear();
            followTask.nextRepathAt = 0;
            followTask.noPathSince = 0;
            followTask.message = followTask.ignoreSafety ? "已切换为无视周围安全的行走模式" : "已恢复安全行走模式";
            return followStatusResponse();
        });
    }

    private String followSafetyReason() {
        if (!client.player.isAlive() || client.player.getHealth() <= 6) return "生命值过低，无法安全跟随";
        if (client.player.isSpectator()) return "旁观模式不能跟随";
        if (client.player.getFoodData().getFoodLevel() <= 6) return "饥饿值过低，无法安全跟随";
        if (client.player.isInLava() || client.player.isInWater()) return "进入液体，已停止跟随";
        if (client.player.isPassenger() || client.player.getAbilities().flying) return "跟随仅支持地面步行，请先下坐骑或结束飞行";
        return null;
    }

    private void tickFollowing() {
        FollowTask task = followTask;
        if (task == null || !task.isActive()) return;
        try {
            if (client.player == null || client.level != task.level || client.gameMode == null) {
                finishFollowing("stopped", "已离开原世界，跟随停止"); return;
            }
            if (System.currentTimeMillis() - task.startedAt >= task.plan.maxMinutes * 60_000) {
                finishFollowing("timeout", "达到最大跟随时间"); return;
            }
            if (tickSurvival()) return;
            String unsafe = followSafetyReason();
            if (unsafe != null) { finishFollowing("safety_stop", unsafe); return; }
            Player target = client.level.players().stream().filter(player -> player.getUUID().equals(task.targetUuid)
                && player != client.player && player.isAlive() && !player.isSpectator()).findFirst().orElse(null);
            if (target == null || target.distanceToSqr(client.player) > 64 * 64) {
                finishFollowing("target_lost", "目标已离线、离开加载范围或超过 64 格，跟随停止"); return;
            }
            task.distance = Math.sqrt(target.distanceToSqr(client.player));
            task.destination = target.blockPosition();
            if (client.isPaused() || ClientScreen.current(client) != null) {
                releaseFollowInput(); task.state = "paused"; task.message = "等待关闭界面或恢复游戏后继续跟随 " + task.targetName;
                task.lastPosition = client.player.position(); task.stalledTicks = 0;
                task.waypoints.clear(); task.nextRepathAt = 0; task.noPathSince = 0; return;
            }
            boolean grounded = client.player.onGround();
            if (grounded && FollowPathfinder.withinFollowDistance(client.player.getX(), client.player.getY(), client.player.getZ(),
                target.getX(), target.getY(), target.getZ(), task.plan.followDistance)) {
                releaseFollowInput(); task.state = "holding"; task.message = "已靠近 " + task.targetName + "，正在保持距离";
                task.navigation = "holding"; task.waypoints.clear(); task.nextRepathAt = 0; task.noPathSince = 0;
                task.stalledTicks = 0; task.lastPosition = client.player.position(); return;
            }
            if (task.state.equals("following") && client.player.position().distanceToSqr(task.lastPosition) < 0.0025) task.stalledTicks++;
            else task.stalledTicks = 0;
            task.lastPosition = client.player.position();
            if (task.stalledTicks >= 50) { finishFollowing("stuck", "连续 5 秒无法移动，跟随停止"); return; }
            while (grounded && !task.waypoints.isEmpty()) {
                var point = task.waypoints.peek();
                if (Math.hypot(point.centerX() - client.player.getX(), point.centerZ() - client.player.getZ()) > 0.22
                    || Math.abs(point.y() - client.player.getY()) > 0.25) break;
                task.waypoints.remove();
            }
            long now = System.currentTimeMillis();
            if (grounded && (task.waypoints.isEmpty() || now >= task.nextRepathAt || task.stalledTicks >= 10)) {
                if (now >= task.nextRepathAt || !task.waypoints.isEmpty()) {
                    var terrain = new FollowTerrain(task.ignoreSafety);
                    var start = new FollowPathfinder.Point(client.player.blockPosition().getX(), client.player.getY(), client.player.blockPosition().getZ());
                    var route = FollowPathfinder.find(terrain, start, target.getX(), target.getY(), target.getZ(), task.plan.followDistance);
                    task.waypoints.clear();
                    task.waypoints.addAll(route.steps());
                    if (task.waypoints.isEmpty() && route.reachesTarget()) task.waypoints.add(start);
                    task.nextRepathAt = now + 750;
                }
            }
            if (task.waypoints.isEmpty()) {
                releaseFollowInput();
                task.navigation = "searching"; task.state = "pathfinding";
                task.message = "正在为跟随 " + task.targetName + " 寻找可通行路线";
                if (task.noPathSince == 0) task.noPathSince = now;
                if (now - task.noPathSince >= 5000) finishFollowing("stuck", "附近没有可通行路线（一格跳跃、落差小于四格），跟随停止");
                return;
            }
            var next = task.waypoints.peek();
            if (grounded && !new FollowTerrain(task.ignoreSafety).canMove(client.player.getX(), client.player.getY(), client.player.getZ(), next.centerX(), next.y(), next.centerZ())) {
                releaseFollowInput(); task.waypoints.clear(); task.nextRepathAt = 0;
                task.state = "pathfinding"; task.navigation = "searching"; task.message = "路线已受阻，正在重新寻找绕行路线";
                if (task.noPathSince == 0) task.noPathSince = now;
                if (now - task.noPathSince >= 5000) finishFollowing("stuck", "无法通过前方地形，跟随停止");
                return;
            }
            task.noPathSince = 0;
            double dx = next.centerX() - client.player.getX();
            double dz = next.centerZ() - client.player.getZ();
            double horizontal = Math.hypot(dx, dz);
            boolean jump = grounded && next.y() - client.player.getY() > 0.6 && horizontal <= 1.35;
            client.player.setYRot((float) Math.toDegrees(Math.atan2(-dx, dz)));
            client.options.keyJump.setDown(jump);
            client.options.keyUp.setDown(horizontal > 0.12);
            task.state = "following";
            task.navigation = jump ? "jumping" : next.y() < client.player.getY() - 0.6 ? "dropping" : "walking";
            task.message = "正在跟随 " + task.targetName;
        } catch (Throwable failure) {
            LOGGER.warn("ControlMe following failed", failure);
            finishFollowing("error", failure.getMessage() == null ? "跟随执行异常" : failure.getMessage());
        }
    }

    /** Uses real collision shapes, including slabs/stairs, rather than full-block support faces. */
    private final class FollowTerrain implements FollowPathfinder.Terrain {
        private final Map<FollowPathfinder.Point, List<Double>> heights = new HashMap<>();
        private final boolean ignoreSafety;
        private final Set<AABB> removed;

        private FollowTerrain(boolean ignoreSafety) { this(ignoreSafety, Set.of()); }

        private FollowTerrain(boolean ignoreSafety, Set<AABB> removed) {
            this.ignoreSafety = ignoreSafety;
            this.removed = removed;
        }

        private AABB body(double x, double y, double z) {
            double radius = client.player.getBbWidth() / 2.0 - 0.001;
            return new AABB(x - radius, y + 0.001, z - radius, x + radius, y + client.player.getBbHeight(), z + radius);
        }

        private boolean clear(AABB box) {
            for (int x = (int) Math.floor(box.minX); x <= (int) Math.floor(box.maxX); x++) {
                for (int z = (int) Math.floor(box.minZ); z <= (int) Math.floor(box.maxZ); z++) {
                    for (int y = (int) Math.floor(box.minY - 0.02); y <= (int) Math.floor(box.maxY - 0.001); y++) {
                        BlockPos pos = new BlockPos(x, y, z);
                        if (!client.level.isLoaded(pos)) return false;
                        var state = client.level.getBlockState(pos);
                        if (!ignoreSafety && (!state.getFluidState().isEmpty() || FOLLOW_HAZARDS.contains(state.getBlock().builtInRegistryHolder().getRegisteredName()))) return false;
                    }
                }
            }
            return collisionFree(box);
        }

        private boolean collisionFree(AABB box) {
            if (removed.isEmpty()) return client.level.noCollision(client.player, box);
            if (!client.level.noEntityCollision(client.player, box) || !client.level.noBorderCollision(client.player, box)) return false;
            for (var shape : client.level.getBlockCollisions(client.player, box)) {
                if (!removed.contains(shape.bounds())) return false;
            }
            return true;
        }

        private boolean standable(double x, double y, double z) {
            var box = body(x, y, z);
            return clear(box) && !collisionFree(box.move(0, -0.05, 0));
        }

        @Override
        public List<Double> standingHeights(int x, int z, double minY, double maxY) {
            var key = new FollowPathfinder.Point(x, maxY, z);
            return heights.computeIfAbsent(key, unused -> {
                Set<Double> candidates = new HashSet<>();
                for (int y = (int) Math.floor(minY) - 1; y <= (int) Math.floor(maxY); y++) {
                    BlockPos pos = new BlockPos(x, y, z);
                    if (!client.level.isLoaded(pos) || !removed.isEmpty() && removed.contains(new AABB(pos))) continue;
                    for (var shape : client.level.getBlockState(pos).getCollisionShape(client.level, pos).toAabbs()) {
                        double top = y + shape.maxY;
                        if (top < minY - 0.0001 || top > maxY + 0.0001) continue;
                        if (standable(x + 0.5, top, z + 0.5)) candidates.add(top);
                    }
                }
                List<Double> result = new ArrayList<>(candidates);
                result.sort(Comparator.comparingDouble(value -> Math.abs(value - (maxY - FollowPathfinder.MAX_RISE))));
                return List.copyOf(result);
            });
        }

        @Override
        public boolean canTraverse(FollowPathfinder.Point from, FollowPathfinder.Point to) {
            return canMove(from.centerX(), from.y(), from.centerZ(), to.centerX(), to.y(), to.centerZ());
        }

        @Override
        public boolean allowHeightChange(double fromY, double toY) {
            double rise = toY - fromY;
            return Double.isFinite(rise) && rise <= FollowPathfinder.MAX_RISE + FollowPathfinder.EPSILON
                && (ignoreSafety ? rise > -16.0 : rise > -FollowPathfinder.MAX_DROP + FollowPathfinder.EPSILON);
        }

        @Override
        public double maxDrop() { return ignoreSafety ? 16.0 : FollowPathfinder.MAX_DROP; }

        private boolean canMove(double fromX, double fromY, double fromZ, double toX, double toY, double toZ) {
            if (!allowHeightChange(fromY, toY) || !standable(toX, toY, toZ)) return false;
            boolean jumping = toY - fromY > 0.6;
            double top = jumping ? fromY + 1.25 : Math.max(fromY, toY);
            // Check ascent, horizontal travel, and the landing column separately. A drop
            // need not have support at the source height; it only needs a clear landing.
            return clear(body(fromX, fromY, fromZ).minmax(body(fromX, top, fromZ)))
                && clear(body(fromX, top, fromZ).expandTowards(toX - fromX, 0, toZ - fromZ))
                && clear(body(toX, toY, toZ).minmax(body(toX, top, toZ)));
        }
    }

    private void releaseFollowInput() {
        if (followTask == null || !followTask.ownsInput) return;
        client.options.keyUp.setDown(false);
        client.options.keyJump.setDown(false);
    }

    private void finishFollowing(String state, String message) {
        if (followTask != null) followTask.finish(state, message);
        stopFollowTicker();
    }

    private void stopFollowTicker() {
        releaseFollowInput();
        if (followTask != null) followTask.ownsInput = false;
        if (followTicker != null) { followTicker.cancel(false); followTicker = null; }
    }

    private JsonObject followStatusResponse() {
        JsonObject response = baseResponse();
        response.addProperty("status", followTask == null ? "idle" : followTask.state);
        response.addProperty("ignoreSafety", followTask == null ? followIgnoreSafetyDefault : followTask.ignoreSafety);
        if (followTask != null) response.add("follow", followTask.toJson());
        return response;
    }

    private void handleCraftRequest(HttpExchange exchange, String operation) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("合成请求必须是 JSON 对象")); return; }
        followRequest(exchange, "POST", () -> {
            if (operation.equals("recipes")) return crafting.query(body);
            if (operation.equals("stop")) {
                if (body.size() != 1 || !body.has("taskId") || !body.get("taskId").isJsonPrimitive() || !body.getAsJsonPrimitive("taskId").isString()) throw new IllegalArgumentException("必须提供合成操作 taskId");
                return crafting.cancel(body.get("taskId").getAsString());
            }
            requireAtomicWorld(); requireNoAtomicTask();
            if (miningTask != null && miningTask.isActive() || followTask != null && followTask.isActive()) throw new IllegalStateException("请先停止挖矿或跟随任务再合成");
            return crafting.start(body);
        });
    }

    public static boolean ownsAutomatedItemUse() {
        return gameHooks != null && (gameHooks.combat.ownsItemUse() || gameHooks.autoEat.ownsItemUse());
    }

    public static boolean requestsCombatSprint() {
        return gameHooks != null && gameHooks.combat.requestsSprint();
    }

    public static void onDuelChat(UUID sender, String name, String message, boolean privateMessage) {
        if (gameHooks != null) gameHooks.combat.onDuelChat(sender, name, message, privateMessage);
    }

    public static void onOutgoingDuelChat(String message) {
        if (gameHooks != null) gameHooks.combat.recordOutgoingChat(message);
    }

    public static void onGameTick() {
        if (gameHooks != null) {
            gameHooks.combat.respawnAfterDuel();
            gameHooks.combat.checkCreeperThreats();
            gameHooks.tickSurvival();
        }
    }

    public static void onCombatDamage(net.minecraft.client.player.LocalPlayer player, net.minecraft.world.entity.Entity attacker) {
        if (gameHooks != null) gameHooks.combat.onDamage(player, attacker);
    }

    private boolean canStartDefense() {
        return !hasWorldTask() && !crafting.isActive() && !autoEat.isActive();
    }

    private boolean hasWorldTask() {
        return (miningTask != null && miningTask.isActive())
            || (followTask != null && followTask.isActive() && followTask.level == client.level)
            || (moveTask != null && moveTask.active && moveTask.level == client.level)
            || (atomicTask != null && atomicTask.active && atomicTask.level == client.level)
            || (blueprintTask != null && blueprintTask.active && blueprintTask.level == client.level);
    }

    private boolean tickSurvival() {
        boolean inCombat = combat.isActive();
        // Container transactions and unfinished scaffold steps already own the inventory or movement.
        boolean scaffoldStep = atomicTask != null && atomicTask.active && atomicTask.pillar != null
            && atomicTask.pillar.phase != PillarAssist.Phase.WORK;
        boolean enabled = !crafting.isActive() && !scaffoldStep
            && (inCombat || hasWorldTask() || combat.defenseArmed(client.player));
        return autoEat.tick(enabled, inCombat, combat.hasNearbyThreat(), combat.ownsItemUse(), this::yieldToSurvival);
    }

    private boolean yieldToSurvival() {
        boolean breaking = client.gameMode.isDestroying();
        if (breaking && (atomicTask == null || !atomicTask.active || atomicTask.level != client.level)) return false;
        if (!combat.pauseForFood()) return false;
        if (followTask != null && followTask.isActive() && followTask.level == client.level) {
            releaseFollowInput();
            followTask.waypoints.clear();
            followTask.nextRepathAt = followTask.noPathSince = 0;
            followTask.stalledTicks = 0;
        }
        if (moveTask != null && moveTask.active && moveTask.level == client.level) {
            releaseMoveInput();
            moveTask.waypoints.clear();
            moveTask.nextRepathAt = moveTask.noPathSince = 0;
            moveTask.stalledTicks = 0;
        }
        if (miningTask != null && miningTask.isActive()) {
            releaseForwardInput();
            miningTask.lastDistance = 0;
            miningTask.stalledTicks = 0;
        }
        if (breaking) {
            client.gameMode.stopDestroyBlock();
            if (atomicTask.kind.equals("break")) atomicTask.sent = false;
        }
        return true;
    }

    private void handleCombatRequest(HttpExchange exchange, String operation) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("战斗请求必须是 JSON 对象")); return; }
        followRequest(exchange, "POST", () -> {
            if (operation.equals("targets")) return combat.targets(body);
            if (operation.equals("stop")) return combat.stop(body);
            if (operation.equals("defense")) return combat.armDefense(body);
            if (operation.equals("duel-chat")) return combat.claimDuelChat(body);
            if (operation.equals("duel-outgoing")) return combat.takeOutgoingChat(body);
            if (operation.equals("duel-local")) return combat.claimLocalDuelChat(body);
            if (operation.equals("duel-start")) return combat.startDuel(body);
            requireAtomicActionAvailable();
            if (blueprintTask != null && blueprintTask.active) throw new IllegalStateException("请先停止蓝图建造");
            return combat.start(body);
        });
    }

    private void handleOperationStop(HttpExchange exchange, boolean movement) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final String taskId;
        try { taskId = JsonParser.parseString(readBody(exchange)).getAsJsonObject().get("taskId").getAsString(); }
        catch (Exception failure) { respond(exchange, 400, error("必须提供操作 taskId")); return; }
        followRequest(exchange, "POST", () -> {
            if (movement) {
                if (moveTask == null || !moveTask.id.equals(taskId)) throw new IllegalStateException("移动操作 ID 不匹配");
                finishMove("cancelled", "移动已取消"); return moveStatusResponse();
            }
            if (atomicTask == null || !atomicTask.id.equals(taskId)) throw new IllegalStateException("方块操作 ID 不匹配");
            finishAtomic("cancelled", "方块操作已取消"); return atomicStatusResponse();
        });
    }

    private void handleBlockScan(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("扫描参数无效")); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(scanBlocksResponse(body)); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法扫描方块");
    }

    /** Read exact block state facts for a bounded set of positions. The backend
     * uses this before every blueprint placement so stale or unsafe targets are
     * rejected by the Minecraft client rather than trusted from a cached plan. */
    private void handleBlockInspect(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("检查方块参数无效")); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(inspectBlocksResponse(body)); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法检查方块");
    }

    private static final Set<String> ORE_OPENING_BLOCKS = Set.of("minecraft:stone", "minecraft:deepslate", "minecraft:tuff",
        "minecraft:granite", "minecraft:diorite", "minecraft:andesite", "minecraft:calcite", "minecraft:dirt", "minecraft:netherrack");
    private static final String GRASS_BLOCK = "minecraft:grass_block";
    private static final Set<String> ORE_DROPS = Set.of("minecraft:coal", "minecraft:raw_iron", "minecraft:raw_copper",
        "minecraft:raw_gold", "minecraft:redstone", "minecraft:lapis_lazuli", "minecraft:diamond", "minecraft:emerald",
        "minecraft:quartz", "minecraft:ancient_debris");
    private static final Set<String> DESCENT_ORES = Set.of("minecraft:coal_ore", "minecraft:deepslate_coal_ore",
        "minecraft:iron_ore", "minecraft:deepslate_iron_ore", "minecraft:copper_ore", "minecraft:deepslate_copper_ore",
        "minecraft:gold_ore", "minecraft:deepslate_gold_ore", "minecraft:redstone_ore", "minecraft:deepslate_redstone_ore",
        "minecraft:lapis_ore", "minecraft:deepslate_lapis_ore", "minecraft:diamond_ore", "minecraft:deepslate_diamond_ore",
        "minecraft:emerald_ore", "minecraft:deepslate_emerald_ore", "minecraft:nether_quartz_ore", "minecraft:ancient_debris");

    private void handleOreQuote(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("寻矿估价参数无效")); return; }
        followRequest(exchange, "POST", () -> oreQuoteResponse(body));
    }

    private List<BlockPos> quotePositions(JsonObject body, String key, int limit) {
        if (!body.has(key) || !body.get(key).isJsonArray() || body.getAsJsonArray(key).size() > limit) {
            throw new IllegalArgumentException(key + " 超出估价容量");
        }
        Set<BlockPos> positions = new java.util.LinkedHashSet<>();
        for (var item : body.getAsJsonArray(key)) positions.add(requestBlockPosition(item.getAsJsonObject()));
        return List.copyOf(positions);
    }

    private JsonObject oreQuoteResponse(JsonObject body) {
        requireAtomicWorld();
        if (body.has("directTargets")) return directOreResponse(body);
        if (body.has("pickupItems")) return orePickupResponse(body);
        if (body.has("stairTarget")) return oreStairResponse(body);
        if (body.has("shortcutStand")) return oreShortcutResponse(body);
        validateAtomicBody(body, Set.of("dimension", "stands", "targets", "allowThroughWallMining"), Set.of("dimension", "stands", "targets"));
        requireDimension(body);
        boolean through = readThroughWallMining(body);
        var stands = quotePositions(body, "stands", 24);
        var targets = quotePositions(body, "targets", 64);
        var player = client.player;
        var start = new FollowPathfinder.Point(player.blockPosition().getX(), player.getY(), player.blockPosition().getZ());
        var terrain = new FollowTerrain(false);
        boolean grounded = player.onGround() && terrain.standable(player.getX(), player.getY(), player.getZ());
        Set<FollowPathfinder.Point> destinations = new java.util.LinkedHashSet<>();
        for (BlockPos stand : stands) {
            if (Math.abs(stand.getX() - start.x()) > FollowPathfinder.SEARCH_RADIUS
                || Math.abs(stand.getZ() - start.z()) > FollowPathfinder.SEARCH_RADIUS) continue;
            for (double height : terrain.standingHeights(stand.getX(), stand.getZ(), stand.getY() - 0.5, stand.getY() + 0.5)) {
                destinations.add(new FollowPathfinder.Point(stand.getX(), height, stand.getZ()));
            }
        }
        // Look for reachable starts of a descent, even when no stand can reach the ore yet.
        var descentStands = new java.util.LinkedHashMap<FollowPathfinder.Point, BlockPos>();
        if (grounded && !client.isPaused() && !(ClientScreen.current(client) instanceof ChatScreen)) {
            int standY = player.blockPosition().getY();
            targets.stream().filter(target -> target.getY() < standY && standY - target.getY() <= 32
                    && Math.abs(target.getX() - start.x()) + Math.abs(target.getZ() - start.z()) <= 6)
                .sorted(Comparator.comparingInt(target -> Math.abs(target.getX() - start.x()) + Math.abs(target.getZ() - start.z())
                    + Math.abs(target.getY() - standY))).limit(12).forEach(target -> {
                    BlockPos stand = new BlockPos(target.getX(), standY, target.getZ());
                    Vec3 feet = Vec3.atBottomCenterOf(stand);
                    if (oreDescentRefusal(stand.below(), target, feet) == null
                            && visibleHit(stand.below(), feet.add(0, player.getEyeHeight(), 0)) != null
                            && Double.isFinite(estimateBreakTicks(stand.below()))
                            && (stand.getX() != start.x() || stand.getZ() != start.z()
                                || terrain.canMove(player.getX(), player.getY(), player.getZ(), feet.x, feet.y, feet.z))) {
                        var point = new FollowPathfinder.Point(stand.getX(), stand.getY(), stand.getZ());
                        descentStands.putIfAbsent(point, target);
                        destinations.add(point);
                    }
                });
        }
        long deadline = System.nanoTime() + 45_000_000L;
        var routes = grounded ? FollowPathfinder.quote(terrain, start, destinations, deadline)
            : new FollowPathfinder.Quotes(Map.of(), true);
        Map<FollowPathfinder.Point, Double> reachable = new java.util.LinkedHashMap<>();
        if (grounded) reachable.put(start, 0.0);
        routes.ticks().entrySet().stream().sorted(Map.Entry.comparingByValue())
            .forEach(entry -> reachable.putIfAbsent(entry.getKey(), entry.getValue()));
        JsonArray quotes = new JsonArray();
        boolean incomplete = routes.budgetExhausted();
        Map<BlockPos, Double> breakTimes = new HashMap<>();
        Map<String, Integer> scaffoldInventory = pillarInventory();
        Map<String, Double> recoveryTimes = new HashMap<>();
        long inspectionDeadline = System.nanoTime() + 20_000_000L;
        for (var entry : reachable.entrySet()) {
            if (System.nanoTime() - inspectionDeadline >= 0) { incomplete = true; break; }
            var point = entry.getKey();
            boolean here = point.equals(start);
            Vec3 eye = here ? player.getEyePosition() : new Vec3(point.centerX(), point.y() + player.getEyeHeight(), point.centerZ());
            Vec3 feet = here ? player.position() : new Vec3(point.centerX(), point.y(), point.centerZ());
            JsonArray opportunities = new JsonArray();
            for (BlockPos target : targets) {
                if (System.nanoTime() - inspectionDeadline >= 0) { incomplete = true; break; }
                if (!client.level.isLoaded(target) || supportsPlayer(target, feet)) continue;
                boolean inReach = eye.distanceToSqr(Vec3.atCenterOf(target)) <= 4.5 * 4.5;
                PillarAssist pillar = null;
                double recoveryTicks = 0;
                if (!inReach) {
                    if (scaffoldInventory.isEmpty()) continue;
                    int height = pillarHeight(target, null, feet, eye);
                    if (height == 0) continue;
                    String material = PillarAssist.selectMaterial(scaffoldInventory, height, null);
                    if (material == null) continue;
                    BlockPos base = BlockPos.containing(feet);
                    var materialState = BuiltInRegistries.BLOCK.getValue(Identifier.parse(material)).defaultBlockState();
                    recoveryTicks = height * recoveryTimes.computeIfAbsent(material, unused -> estimateBreakTicks(base, materialState));
                    if (!Double.isFinite(recoveryTicks)) continue;
                    pillar = new PillarAssist(base, height, material);
                }
                double ticks = breakTimes.computeIfAbsent(target, this::estimateBreakTicks);
                if (!Double.isFinite(ticks)) continue;
                BlockPos opening = null;
                boolean occluded = inReach && visibleHit(target, eye) == null;
                if (occluded && !through) {
                    opening = quoteOreOpening(target, eye, feet, targets, breakTimes);
                    if (opening == null) continue;
                }
                JsonObject opportunity = MiningTask.blockPositionJson(target);
                opportunity.addProperty("blockId", client.level.getBlockState(target).getBlock().builtInRegistryHolder().getRegisteredName());
                opportunity.addProperty("miningTicks", ticks);
                double pickupTicks = 10 + 5 * feet.distanceTo(Vec3.atCenterOf(target));
                if (occluded && through) pickupTicks += 30;
                opportunity.addProperty("pickupTicks", pickupTicks);
                if (pillar != null) {
                    JsonObject scaffold = new JsonObject();
                    scaffold.addProperty("height", pillar.height);
                    scaffold.addProperty("material", pillar.material);
                    scaffold.addProperty("recoveryTicks", recoveryTicks);
                    opportunity.add("pillar", scaffold);
                }
                if (opening != null) {
                    JsonObject action = MiningTask.blockPositionJson(opening);
                    action.addProperty("blockId", client.level.getBlockState(opening).getBlock().builtInRegistryHolder().getRegisteredName());
                    action.addProperty("ticks", breakTimes.get(opening));
                    opportunity.add("opening", action);
                }
                opportunities.add(opportunity);
            }
            if (opportunities.isEmpty()) continue;
            JsonObject quote = new JsonObject();
            quote.add("stand", MiningTask.blockPositionJson(new BlockPos(point.x(), (int) Math.round(point.y()), point.z())));
            quote.addProperty("standingY", point.y());
            quote.addProperty("here", here);
            quote.addProperty("travelTicks", entry.getValue());
            quote.add("ores", opportunities);
            quotes.add(quote);
        }
        JsonObject response = baseResponse();
        response.addProperty("dimension", client.level.dimension().identifier().toString());
        response.addProperty("budgetExhausted", incomplete);
        response.addProperty("localRadius", FollowPathfinder.SEARCH_RADIUS);
        response.addProperty("shortcutSupported", true);
        response.addProperty("staircaseSupported", true);
        response.add("quotes", quotes);
        BlockPos step = player.blockPosition().below();
        var descentTarget = targets.stream().filter(target -> inDescentColumn(step, target))
            .max(Comparator.comparingInt(BlockPos::getY)).orElse(null);
        if (descentTarget != null) {
            String reason = descentReady() ? oreDescentRefusal(step, descentTarget, player.position()) : "unstable_stance";
            if (reason == null && visibleHit(step) == null) reason = "obstructed";
            if (reason == null && !Double.isFinite(estimateBreakTicks(step))) reason = "no_suitable_tool";
            if (reason == null) {
                JsonObject descent = MiningTask.blockPositionJson(step);
                descent.addProperty("blockId", client.level.getBlockState(step).getBlock().builtInRegistryHolder().getRegisteredName());
                descent.add("target", MiningTask.blockPositionJson(descentTarget));
                response.add("descent", descent);
            } else {
                JsonObject rejected = MiningTask.blockPositionJson(step);
                rejected.add("target", MiningTask.blockPositionJson(descentTarget));
                rejected.addProperty("reason", reason);
                response.add("descentRejected", rejected);
            }
        }
        if (!response.has("descent")) {
            for (var entry : reachable.entrySet()) {
                var point = entry.getKey();
                BlockPos target = descentStands.get(point);
                if (target == null) continue;
                var approach = new JsonObject();
                approach.add("stand", MiningTask.blockPositionJson(new BlockPos(point.x(), (int) point.y(), point.z())));
                approach.add("target", MiningTask.blockPositionJson(target));
                response.add("descentApproach", approach);
                break;
            }
        }
        return response;
    }

    private static boolean inDescentColumn(BlockPos step, BlockPos target) {
        return target.getX() == step.getX() && target.getZ() == step.getZ()
            && target.getY() <= step.getY() && step.getY() - target.getY() < 32;
    }

    private boolean safeOreDescent(BlockPos step, BlockPos target) {
        return descentReady() && oreDescentRefusal(step, target, client.player.position()) == null;
    }

    private JsonObject directOreResponse(JsonObject body) {
        validateAtomicBody(body, Set.of("dimension", "directTargets", "maxCuts"), Set.of("dimension", "directTargets", "maxCuts"));
        requireDimension(body);
        int maxCuts = integerField(body, "maxCuts", 0, 512, 0);
        BlockPos start = client.player.blockPosition();
        var response = baseResponse();
        response.addProperty("dimension", body.get("dimension").getAsString());
        var terrain = new FollowTerrain(false);
        var feet = client.player.position();
        var tools = new HashMap<BlockPos, Boolean>();
        var targets = quotePositions(body, "directTargets", 64).stream().filter(pos -> directOreTarget(pos, tools)).toList();
        if (targets.isEmpty() || !client.player.onGround() || !terrain.standable(feet.x, feet.y, feet.z)) return response;
        var movements = new HashMap<BlockPos, List<OreRoute.Step>>();
        var search = OreRoute.find(new OreRoute.Terrain() {
            @Override public List<OreRoute.Step> steps(BlockPos from) {
                return movements.computeIfAbsent(from, unused -> directOreSteps(start, from, targets, tools));
            }

            @Override public BlockPos mineable(BlockPos from) {
                return directOreGoal(start, from, targets, tools);
            }
        }, start, targets, maxCuts, System.nanoTime() + 80_000_000L);
        response.addProperty("budgetExhausted", search.exhausted());
        var plan = search.plan();
        if (plan == null) return response;
        JsonObject route = new JsonObject();
        route.add("target", MiningTask.blockPositionJson(plan.target()));
        route.addProperty("distance", plan.distance());
        var step = plan.first();
        if (step == null && plan.target().equals(start.below())) {
            if (safeOreDescent(plan.target(), plan.target()) && visibleHit(plan.target()) != null) {
                route.addProperty("mineBelow", true);
            } else if (!insideDescentColumn(start, feet) && terrain.canMove(feet.x, feet.y, feet.z, start.getX() + 0.5, start.getY(), start.getZ() + 0.5)) {
                route.add("landing", MiningTask.blockPositionJson(start));
            } else return response;
        } else if (step != null) {
            route.add("landing", MiningTask.blockPositionJson(step.landing()));
            if (!step.blocks().isEmpty()) {
                BlockPos block = step.blocks().stream().filter(pos -> withinInteractionReach(pos) && visibleHit(pos) != null).findFirst().orElse(null);
                boolean needsCenter = step.landing().equals(start.below()) && !insideDescentColumn(start, feet);
                if (needsCenter && terrain.canMove(feet.x, feet.y, feet.z, start.getX() + 0.5, start.getY(), start.getZ() + 0.5)) {
                    route.add("landing", MiningTask.blockPositionJson(start));
                } else if (block != null && !needsCenter) {
                    JsonObject obstacle = MiningTask.blockPositionJson(block);
                    obstacle.addProperty("blockId", client.level.getBlockState(block).getBlock().builtInRegistryHolder().getRegisteredName());
                    route.add("obstacle", obstacle);
                } else return response;
            }
        }
        response.add("directRoute", route);
        return response;
    }

    private boolean directOreTarget(BlockPos pos, Map<BlockPos, Boolean> tools) {
        return client.level.isLoaded(pos)
            && DESCENT_ORES.contains(client.level.getBlockState(pos).getBlock().builtInRegistryHolder().getRegisteredName())
            && directBreakable(pos, tools);
    }

    private BlockPos directOreGoal(BlockPos start, BlockPos from, List<BlockPos> targets, Map<BlockPos, Boolean> tools) {
        var player = client.player;
        boolean here = start.equals(from);
        var feet = here ? player.position() : Vec3.atBottomCenterOf(from);
        var eye = here ? player.getEyePosition() : feet.add(0, player.getEyeHeight(), 0);
        for (var target : targets) {
            if (from.distSqr(target) > 4) continue;
            if (target.equals(from.below())) {
                if (directOreBlocks(from, target, here ? feet : null, tools) != null
                        && (!here || visibleHit(target, eye) != null || !insideDescentColumn(from, feet))) return target;
                continue;
            }
            if (supportsPlayer(target, feet) || target.equals(from) || target.equals(from.above())) continue;
            if (here ? visibleHit(target, eye) != null : visibleDirectOre(from, target, eye)) return target;
        }
        return null;
    }

    private boolean visibleDirectOre(BlockPos from, BlockPos target, Vec3 eye) {
        for (var face : Direction.values()) {
            Vec3 aim = Vec3.atCenterOf(target).add(face.getStepX() * 0.499, face.getStepY() * 0.499, face.getStepZ() * 0.499);
            var hit = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, client.player) {
                @Override public VoxelShape getBlockShape(BlockState state, BlockGetter world, BlockPos pos) {
                    return pos.equals(from) || pos.equals(from.above()) ? Shapes.empty() : super.getBlockShape(state, world, pos);
                }
            });
            if (hit.getType() == HitResult.Type.BLOCK && target.equals(hit.getBlockPos())) return true;
        }
        return false;
    }

    private List<OreRoute.Step> directOreSteps(BlockPos start, BlockPos from, List<BlockPos> targets, Map<BlockPos, Boolean> tools) {
        var steps = new ArrayList<OreRoute.Step>();
        Vec3 actualFeet = start.equals(from) ? client.player.position() : null;
        var landings = new ArrayList<BlockPos>();
        landings.add(from.below());
        for (var direction : Direction.Plane.HORIZONTAL) {
            for (int dy = -3; dy <= 1; dy++) landings.add(from.relative(direction).offset(0, dy, 0));
        }
        for (int dx : List.of(-1, 1)) for (int dz : List.of(-1, 1)) {
            var landing = from.offset(dx, 0, dz);
            if (new FollowTerrain(false).canTraverseDiagonal(new FollowPathfinder.Point(from.getX(), from.getY(), from.getZ()),
                    new FollowPathfinder.Point(landing.getX(), landing.getY(), landing.getZ()))) landings.add(landing);
        }
        for (var landing : landings) {
            if (Math.abs(landing.getX() - start.getX()) > 18 || Math.abs(landing.getZ() - start.getZ()) > 18
                    || Math.abs(landing.getY() - start.getY()) > 18) continue;
            var blocks = directOreBlocks(from, landing, actualFeet, tools);
            if (blocks == null || blocks.stream().anyMatch(targets::contains)) continue;
            if (actualFeet != null && !blocks.isEmpty() && !landing.equals(from.below())
                    && blocks.stream().noneMatch(pos -> withinInteractionReach(pos) && visibleHit(pos) != null)) continue;
            steps.add(new OreRoute.Step(landing, blocks, Math.sqrt(from.distSqr(landing))));
        }
        return steps;
    }

    private List<BlockPos> directOreBlocks(BlockPos from, BlockPos landing, Vec3 actualFeet, Map<BlockPos, Boolean> tools) {
        int horizontal = Math.abs(landing.getX() - from.getX()) + Math.abs(landing.getZ() - from.getZ());
        int rise = landing.getY() - from.getY();
        if (horizontal > 2 || rise < -3 || rise > 1 || !fullPillarSupport(landing.below())
                || client.level.getBlockState(landing.below()).getBlock() instanceof FallingBlock) return null;
        var center = Vec3.atBottomCenterOf(from);
        if (horizontal == 0) {
            if (rise != -1 || (actualFeet != null && Math.abs(actualFeet.y - from.getY()) > 0.05)
                    || !fullPillarSupport(landing) || !directBreakable(landing, tools)) return null;
            Set<AABB> removed = actualFeet == null ? Set.of(new AABB(landing), new AABB(from), new AABB(from.above()))
                : Set.of(new AABB(landing));
            Vec3 feet = actualFeet != null && insideDescentColumn(from, actualFeet) ? actualFeet : center;
            return safeDescentLanding(landing, feet, removed) ? List.of(landing) : null;
        }
        Vec3 feet = actualFeet == null ? center : actualFeet;
        var destination = Vec3.atBottomCenterOf(landing);
        var terrain = new FollowTerrain(false);
        double top = destination.y - feet.y > 0.6 ? feet.y + 1.25 : Math.max(feet.y, destination.y);
        var originBody = terrain.body(feet.x, feet.y, feet.z);
        var topBody = terrain.body(feet.x, top, feet.z);
        var landingBody = terrain.body(destination.x, destination.y, destination.z);
        var swept = List.of(originBody.minmax(topBody), topBody.expandTowards(destination.x - feet.x, 0, destination.z - feet.z),
            landingBody.minmax(terrain.body(destination.x, top, destination.z)));
        var ignored = new HashSet<AABB>();
        if (actualFeet == null) {
            ignored.add(new AABB(from));
            ignored.add(new AABB(from.above()));
        }
        var blocks = new ArrayList<BlockPos>();
        for (var volume : swept) {
            for (var pos : BlockPos.betweenClosed(BlockPos.containing(volume.minX, volume.minY - 1, volume.minZ),
                    BlockPos.containing(volume.maxX, volume.maxY, volume.maxZ))) {
                if (!client.level.isLoaded(pos)) return null;
                var shape = client.level.getBlockState(pos).getCollisionShape(client.level, pos).move(pos.getX(), pos.getY(), pos.getZ());
                if (shape.isEmpty() || ignored.contains(shape.bounds()) || shape.toAabbs().stream().noneMatch(volume::intersects)) continue;
                if (actualFeet == null && (pos.equals(from) || pos.equals(from.above()))) {
                    ignored.add(shape.bounds());
                } else {
                    if (horizontal > 1 || pos.equals(from.below()) || pos.equals(landing.below()) || !directBreakable(pos, tools)) return null;
                    ignored.add(shape.bounds());
                    blocks.add(pos.immutable());
                }
            }
        }
        if (!new FollowTerrain(false, ignored).canMove(feet.x, feet.y, feet.z, destination.x, destination.y, destination.z)) return null;
        return blocks;
    }

    private boolean directBreakable(BlockPos pos, Map<BlockPos, Boolean> tools) {
        return tools.computeIfAbsent(pos, key -> {
            if (!client.level.isLoaded(key) || !dryOreOpening(key)) return false;
            var state = client.level.getBlockState(key);
            return !state.hasBlockEntity() && !FOLLOW_HAZARDS.contains(state.getBlock().builtInRegistryHolder().getRegisteredName())
                && !(state.getBlock() instanceof FallingBlock)
                && client.level.getWorldBorder().isWithinBounds(key)
                && state.getDestroySpeed(client.level, key) >= 0 && breakSlot(key, state, true) >= 0;
        });
    }

    private ItemEntity pickupItem(int entityId) {
        if (!(client.level.getEntity(entityId) instanceof ItemEntity item) || item.isRemoved()
                || item.distanceToSqr(client.player) > 64 || !client.level.isLoaded(item.blockPosition())) return null;
        String id = item.getItem().getItem().builtInRegistryHolder().getRegisteredName();
        return ORE_DROPS.contains(id) ? item : null;
    }

    private boolean pickupReaches(FollowTerrain terrain, Vec3 feet, ItemEntity item) {
        return terrain.body(feet.x, feet.y, feet.z).inflate(0.5, 0.25, 0.5).intersects(item.getBoundingBox());
    }

    private JsonObject orePickupResponse(JsonObject body) {
        validateAtomicBody(body, Set.of("dimension", "pickupItems", "maxCuts", "pickupLanding"), Set.of("dimension", "pickupItems", "maxCuts"));
        requireDimension(body);
        int maxCuts = integerField(body, "maxCuts", 0, 3, 0);
        if (!body.get("pickupItems").isJsonArray() || body.getAsJsonArray("pickupItems").size() > 8) {
            throw new IllegalArgumentException("pickupItems 最多包含 8 个掉落物 ID");
        }
        var items = new ArrayList<ItemEntity>();
        for (var value : body.getAsJsonArray("pickupItems")) {
            if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()
                    || value.getAsDouble() != value.getAsInt()) throw new IllegalArgumentException("掉落物 ID 必须是整数");
            var item = pickupItem(value.getAsInt());
            if (item != null) items.add(item);
        }
        var response = baseResponse();
        response.addProperty("dimension", body.get("dimension").getAsString());
        if (!descentReady() || items.isEmpty()) return response;
        var player = client.player;
        var origin = player.blockPosition();
        var terrain = new FollowTerrain(false);
        if (!terrain.standable(player.getX(), player.getY(), player.getZ())) return response;
        var start = new FollowPathfinder.Point(origin.getX(), player.getY(), origin.getZ());
        var stands = new java.util.LinkedHashMap<FollowPathfinder.Point, ItemEntity>();
        for (var item : items) {
            var cell = item.blockPosition();
            if (pickupReaches(terrain, player.position(), item)) {
                response.add("pickup", pickupStand(start, item, true));
                return response;
            }
            for (int dx = -1; dx <= 1; dx++) for (int dz = -1; dz <= 1; dz++) {
                int x = cell.getX() + dx, z = cell.getZ() + dz;
                for (double y : terrain.standingHeights(x, z, item.getY() - 2, item.getY() + 0.5)) {
                    var point = new FollowPathfinder.Point(x, y, z);
                    if (pickupReaches(terrain, new Vec3(point.centerX(), y, point.centerZ()), item)) stands.putIfAbsent(point, item);
                }
            }
        }
        var routes = FollowPathfinder.quote(terrain, start, stands.keySet(), System.nanoTime() + 30_000_000L);
        var best = routes.ticks().entrySet().stream().min(Map.Entry.comparingByValue()).orElse(null);
        if (best != null) {
            response.add("pickup", pickupStand(best.getKey(), stands.get(best.getKey()), false));
            return response;
        }
        response.addProperty("budgetExhausted", routes.budgetExhausted());
        if (body.has("pickupLanding")) {
            BlockPos landing = requestBlockPosition(body.getAsJsonObject("pickupLanding"));
            for (var item : items) {
                var cuts = pickupBlockers(item, landing);
                if (cuts != null && cuts.isEmpty()) {
                    response.add("pickupAdvance", pickupStand(new FollowPathfinder.Point(landing.getX(), landing.getY(), landing.getZ()), item, false));
                    return response;
                }
            }
        }
        if (maxCuts == 0 || routes.budgetExhausted() || !stairReady(origin)) return response;
        long openingDeadline = System.nanoTime() + 15_000_000L;
        for (var item : items) {
            var landingCandidates = new ArrayList<BlockPos>();
            landingCandidates.add(origin.below());
            for (Direction direction : Direction.Plane.HORIZONTAL) {
                landingCandidates.add(origin.relative(direction));
                landingCandidates.add(origin.relative(direction).below());
            }
            landingCandidates.sort(Comparator.comparingDouble(landing -> item.position().distanceToSqr(Vec3.atBottomCenterOf(landing))));
            for (var landing : landingCandidates) {
                if (System.nanoTime() - openingDeadline >= 0) return response;
                var cuts = pickupBlockers(item, landing);
                if (cuts == null || cuts.isEmpty() || cuts.size() > maxCuts) continue;
                var block = cuts.stream().filter(pos -> withinInteractionReach(pos) && visibleHit(pos) != null).findFirst().orElse(null);
                if (block == null) continue;
                JsonObject opening = MiningTask.blockPositionJson(block);
                opening.addProperty("blockId", client.level.getBlockState(block).getBlock().builtInRegistryHolder().getRegisteredName());
                opening.addProperty("entityId", item.getId());
                opening.add("landing", MiningTask.blockPositionJson(landing));
                response.add("pickupOpening", opening);
                return response;
            }
        }
        return response;
    }

    private JsonObject pickupStand(FollowPathfinder.Point point, ItemEntity item, boolean here) {
        JsonObject result = MiningTask.blockPositionJson(new BlockPos(point.x(), (int) Math.floor(point.y()), point.z()));
        result.addProperty("entityId", item.getId());
        result.addProperty("standingY", point.y());
        result.addProperty("here", here);
        return result;
    }

    private List<BlockPos> pickupBlockers(ItemEntity item, BlockPos landing) {
        var player = client.player;
        var origin = player.blockPosition();
        int horizontal = Math.abs(landing.getX() - origin.getX()) + Math.abs(landing.getZ() - origin.getZ());
        int drop = origin.getY() - landing.getY();
        var feet = Vec3.atBottomCenterOf(landing);
        if (horizontal > 1 || drop < 0 || drop > 1 || item.distanceToSqr(feet) >= item.distanceToSqr(player)
                || item.distanceToSqr(feet) > 16 || !stairReady(origin)) return null;
        if (horizontal == 0) {
            if (drop != 1 || item.blockPosition().getX() != landing.getX() || item.blockPosition().getZ() != landing.getZ()
                    || item.getY() >= landing.getY() || !dryOreOpening(landing)) return null;
            String id = client.level.getBlockState(landing).getBlock().builtInRegistryHolder().getRegisteredName();
            return (ORE_OPENING_BLOCKS.contains(id) || GRASS_BLOCK.equals(id)) && Double.isFinite(estimateBreakTicks(landing))
                && safeDescentLanding(landing, player.position(), Set.of(new AABB(landing))) ? List.of(landing) : null;
        }
        if (!client.level.isLoaded(landing.below()) || client.level.getBlockState(landing.below()).getBlock() instanceof FallingBlock) return null;
        List<BlockPos> cuts = corridorBlockers(origin, landing, drop);
        if (cuts == null) return null;
        var removed = new HashSet<AABB>();
        for (var pos : cuts) removed.add(new AABB(pos));
        return new FollowTerrain(false, removed).canMove(player.getX(), player.getY(), player.getZ(), feet.x, feet.y, feet.z) ? cuts : null;
    }

    private boolean descentReady() {
        return client.player.onGround() && !client.isPaused() && !(ClientScreen.current(client) instanceof ChatScreen);
    }

    private String oreDescentRefusal(BlockPos step, BlockPos target, Vec3 feet) {
        var origin = BlockPos.containing(feet);
        if (!step.equals(origin.below()) || !inDescentColumn(step, target) || !client.level.isLoaded(target)
                || !DESCENT_ORES.contains(client.level.getBlockState(target).getBlock().builtInRegistryHolder().getRegisteredName())) return "invalid_target";
        if (Math.abs(feet.y - origin.getY()) > 0.05 || !fullPillarSupport(step)
                || !new FollowTerrain(false).standable(feet.x, feet.y, feet.z)) return "unstable_stance";
        if (!insideDescentColumn(origin, feet)) return "off_center";
        if (!dryOreOpening(step)) return "unsafe_neighbors";
        String id = client.level.getBlockState(step).getBlock().builtInRegistryHolder().getRegisteredName();
        if (!step.equals(target) && !ORE_OPENING_BLOCKS.contains(id) && !GRASS_BLOCK.equals(id)) return "unsupported_cover";
        return safeDescentLanding(step, feet, Set.of(new AABB(step))) ? null : "unsafe_landing";
    }

    private boolean insideDescentColumn(BlockPos column, Vec3 feet) {
        double radius = client.player.getBbWidth() / 2.0;
        return feet.x - radius >= column.getX() && feet.x + radius <= column.getX() + 1
            && feet.z - radius >= column.getZ() && feet.z + radius <= column.getZ() + 1;
    }

    private boolean safeDescentLanding(BlockPos landing, Vec3 feet, Set<AABB> removed) {
        return insideDescentColumn(landing, feet) && fullPillarSupport(landing.below())
            && !(client.level.getBlockState(landing.below()).getBlock() instanceof FallingBlock)
            && new FollowTerrain(false, removed).standable(feet.x, landing.getY(), feet.z);
    }

    private JsonObject oreStairResponse(JsonObject body) {
        validateAtomicBody(body, Set.of("dimension", "stairTarget", "landing", "maxCuts"), Set.of("dimension", "stairTarget", "maxCuts"));
        requireDimension(body);
        BlockPos target = requestBlockPosition(body.getAsJsonObject("stairTarget"));
        int maxCuts = integerField(body, "maxCuts", 0, 3, 0);
        var player = client.player;
        var origin = player.blockPosition();
        var response = baseResponse();
        response.addProperty("dimension", body.get("dimension").getAsString());
        if (!stairReady(origin) || !client.level.isLoaded(target)
                || origin.getY() - target.getY() < 2 || origin.getY() - target.getY() > 6
                || Math.hypot(origin.getX() - target.getX(), origin.getZ() - target.getZ()) > 4) return response;
        var terrain = new FollowTerrain(false);
        List<BlockPos> landings = new ArrayList<>();
        boolean directlyAbove = origin.getX() == target.getX() && origin.getZ() == target.getZ();
        if (body.has("landing")) {
            if (directlyAbove) return response;
            landings.add(requestBlockPosition(body.getAsJsonObject("landing")));
        } else {
            for (Direction direction : Direction.Plane.HORIZONTAL) {
                var neighbor = origin.relative(direction);
                landings.add(directlyAbove ? neighbor : neighbor.below());
            }
            landings.sort(Comparator.comparingDouble(pos -> Math.hypot(pos.getX() - target.getX(), pos.getZ() - target.getZ())));
        }
        if (directlyAbove) {
            var from = new FollowPathfinder.Point(origin.getX(), origin.getY(), origin.getZ());
            for (BlockPos landing : landings) {
                if (!terrain.canTraverse(from, new FollowPathfinder.Point(landing.getX(), landing.getY(), landing.getZ()))) continue;
                response.add("sideStep", MiningTask.blockPositionJson(landing));
                break;
            }
            return response;
        }
        for (BlockPos landing : landings) {
            if ((landing.getX() == target.getX() && landing.getZ() == target.getZ())
                    || Math.hypot(landing.getX() - target.getX(), landing.getZ() - target.getZ()) > 4) continue;
            var blockers = stairBlockers(origin, landing);
            if (blockers == null || blockers.size() > maxCuts) continue;
            if (blockers.isEmpty() && !terrain.canMove(player.getX(), player.getY(), player.getZ(),
                    landing.getX() + 0.5, landing.getY(), landing.getZ() + 0.5)) continue;
            BlockPos next = blockers.stream().filter(pos -> withinInteractionReach(pos) && visibleHit(pos) != null).findFirst().orElse(null);
            if (!blockers.isEmpty() && next == null) continue;
            JsonObject stair = new JsonObject();
            stair.add("landing", MiningTask.blockPositionJson(landing));
            if (next != null) {
                JsonObject obstacle = MiningTask.blockPositionJson(next);
                obstacle.addProperty("blockId", client.level.getBlockState(next).getBlock().builtInRegistryHolder().getRegisteredName());
                stair.add("obstacle", obstacle);
            }
            response.add("stair", stair);
            break;
        }
        return response;
    }

    private boolean stairReady(BlockPos origin) {
        var player = client.player;
        return player.onGround() && !client.isPaused() && !(ClientScreen.current(client) instanceof ChatScreen)
            && Math.abs(player.getY() - origin.getY()) <= 0.05 && fullPillarSupport(origin.below())
            && new FollowTerrain(false).standable(player.getX(), player.getY(), player.getZ());
    }

    private List<BlockPos> stairBlockers(BlockPos origin, BlockPos landing) {
        return corridorBlockers(origin, landing, 1);
    }

    private List<BlockPos> corridorBlockers(BlockPos origin, BlockPos landing, int drop) {
        if (landing.getY() != origin.getY() - drop
                || Math.abs(landing.getX() - origin.getX()) + Math.abs(landing.getZ() - origin.getZ()) != 1
                || !fullPillarSupport(landing.below())) return null;
        var blockers = new ArrayList<BlockPos>(3);
        for (int dy = 1 + drop; dy >= 0; dy--) {
            BlockPos pos = landing.above(dy);
            if (!client.level.isLoaded(pos)) return null;
            if (client.level.getBlockState(pos).isAir()) continue;
            if (!safeOreOpening(pos, client.player.position()) || !fullPillarSupport(pos)
                    || !Double.isFinite(estimateBreakTicks(pos))) return null;
            blockers.add(pos);
        }
        if (!client.level.isLoaded(landing.above(2 + drop)) || client.level.getBlockState(landing.above(2 + drop)).getBlock() instanceof FallingBlock) return null;
        return blockers;
    }

    private boolean safeStairOpening(BlockPos pos, BlockPos landing) {
        var origin = client.player.blockPosition();
        if (!stairReady(origin)) return false;
        var blockers = stairBlockers(origin, landing);
        return blockers != null && blockers.contains(pos);
    }

    private JsonObject oreShortcutResponse(JsonObject body) {
        validateAtomicBody(body, Set.of("dimension", "shortcutStand", "maxCuts"), Set.of("dimension", "shortcutStand", "maxCuts"));
        requireDimension(body);
        BlockPos stand = requestBlockPosition(body.getAsJsonObject("shortcutStand"));
        int maxCuts = integerField(body, "maxCuts", 1, 2, 1);
        var player = client.player;
        var base = player.blockPosition();
        var response = baseResponse();
        response.addProperty("dimension", body.get("dimension").getAsString());
        if (!player.onGround() || client.isPaused() || ClientScreen.current(client) instanceof ChatScreen
                || Math.abs(player.getY() - base.getY()) > 0.05
                || Math.abs(stand.getX() - base.getX()) > FollowPathfinder.SEARCH_RADIUS
                || Math.abs(stand.getZ() - base.getZ()) > FollowPathfinder.SEARCH_RADIUS) return response;
        var start = new FollowPathfinder.Point(base.getX(), player.getY(), base.getZ());
        var terrain = new FollowTerrain(false);
        if (!terrain.standable(player.getX(), player.getY(), player.getZ())) return response;
        Set<FollowPathfinder.Point> destinations = new HashSet<>();
        for (double height : terrain.standingHeights(stand.getX(), stand.getZ(), stand.getY() - 0.5, stand.getY() + 0.5)) {
            destinations.add(new FollowPathfinder.Point(stand.getX(), height, stand.getZ()));
        }
        if (destinations.isEmpty() || destinations.contains(start)) return response;

        var removal = new java.util.LinkedHashMap<BlockPos, Double>();
        BlockPos cell = base;
        for (int step = 0; step < 3; step++) {
            int dx = stand.getX() - cell.getX(), dz = stand.getZ() - cell.getZ();
            if (dx == 0 && dz == 0) break;
            cell = Math.abs(dx) >= Math.abs(dz) ? cell.offset(Integer.signum(dx), 0, 0) : cell.offset(0, 0, Integer.signum(dz));
            if (!fullPillarSupport(cell.below())) break;
            for (BlockPos pos : List.of(cell, cell.above())) {
                if (!client.level.isLoaded(pos)) return response;
                var state = client.level.getBlockState(pos);
                if (state.isAir()) continue;
                if (!safeOreOpening(pos, player.position()) || !fullPillarSupport(pos) || !withinInteractionReach(pos)) return response;
                double ticks = estimateBreakTicks(pos);
                if (!Double.isFinite(ticks)) return response;
                removal.put(pos, ticks);
            }
            if (!removal.isEmpty()) break;
        }
        if (removal.isEmpty() || removal.size() > maxCuts) return response;
        BlockPos first = removal.keySet().stream().filter(pos -> visibleHit(pos) != null).findFirst().orElse(null);
        if (first == null) return response;

        double walkingTicks = FollowPathfinder.quote(terrain, start, destinations, System.nanoTime() + 20_000_000L)
            .ticks().values().stream().mapToDouble(Double::doubleValue).min().orElse(Double.POSITIVE_INFINITY);
        if (!Double.isFinite(walkingTicks)) return response;
        Set<AABB> removed = new HashSet<>();
        removal.keySet().forEach(pos -> removed.add(new AABB(pos)));
        double shortcutTicks = FollowPathfinder.quote(new FollowTerrain(false, removed), start, destinations, System.nanoTime() + 20_000_000L)
            .ticks().values().stream().mapToDouble(Double::doubleValue).min().orElse(Double.POSITIVE_INFINITY);
        double openingTicks = removal.values().stream().mapToDouble(Double::doubleValue).sum();
        if (shortcutTicks + openingTicks + 10 >= walkingTicks) return response;

        JsonObject shortcut = new JsonObject();
        JsonObject obstacle = MiningTask.blockPositionJson(first);
        obstacle.addProperty("blockId", client.level.getBlockState(first).getBlock().builtInRegistryHolder().getRegisteredName());
        shortcut.add("obstacle", obstacle);
        shortcut.addProperty("walkingTicks", walkingTicks);
        shortcut.addProperty("shortcutTicks", shortcutTicks);
        shortcut.addProperty("openingTicks", openingTicks);
        shortcut.addProperty("cuts", removal.size());
        response.add("shortcut", shortcut);
        return response;
    }

    private boolean supportsPlayer(BlockPos pos, Vec3 feet) {
        return pos.getY() < feet.y && Math.abs(pos.getX() + 0.5 - feet.x) < 1 && Math.abs(pos.getZ() + 0.5 - feet.z) < 1;
    }

    private double estimateBreakTicks(BlockPos pos) {
        return estimateBreakTicks(pos, client.level.getBlockState(pos));
    }

    private double estimateBreakTicks(BlockPos pos, BlockState state) {
        double hardness = state.getDestroySpeed(client.level, pos);
        if (state.isAir() || hardness < 0 || !state.getFluidState().isEmpty()) return Double.POSITIVE_INFINITY;
        double speed = 0;
        int chosen = -1;
        for (int slot = 0; slot < 36; slot++) {
            var stack = client.player.getInventory().getItem(slot);
            if (stack.isBroken() || !stack.canDestroyBlock(state, client.level, pos, client.player)
                || (state.requiresCorrectToolForDrops() && !stack.isCorrectToolForDrops(state))) continue;
            double candidate = stack.getDestroySpeed(state);
            if (candidate > speed) { speed = candidate; chosen = slot; }
        }
        if (chosen < 0) return Double.POSITIVE_INFINITY;
        return Math.max(1, Math.ceil(hardness * 30 / speed)) + 14 + (chosen >= 9 ? 4 : 0);
    }

    private boolean safeOreOpening(BlockPos pos, Vec3 feet) {
        if (!client.level.isLoaded(pos) || supportsPlayer(pos, feet)) return false;
        var state = client.level.getBlockState(pos);
        return ORE_OPENING_BLOCKS.contains(state.getBlock().builtInRegistryHolder().getRegisteredName()) && dryOreOpening(pos);
    }

    private boolean dryOreOpening(BlockPos pos) {
        for (Direction direction : Direction.values()) {
            BlockPos neighbor = pos.relative(direction);
            if (!client.level.isLoaded(neighbor) || !client.level.getFluidState(neighbor).isEmpty()) return false;
            if (direction == Direction.UP && client.level.getBlockState(neighbor).getBlock() instanceof FallingBlock) return false;
        }
        return true;
    }

    private BlockPos quoteOreOpening(BlockPos target, Vec3 eye, Vec3 feet, List<BlockPos> targets, Map<BlockPos, Double> breakTimes) {
        BlockPos best = null;
        double bestTicks = Double.POSITIVE_INFINITY;
        for (Direction face : Direction.values()) {
            Vec3 aim = Vec3.atCenterOf(target).add(face.getStepX() * 0.499, face.getStepY() * 0.499, face.getStepZ() * 0.499);
            var hit = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, client.player));
            if (hit.getType() != HitResult.Type.BLOCK) continue;
            BlockPos blocker = hit.getBlockPos();
            if (blocker.equals(target) || targets.contains(blocker) || !safeOreOpening(blocker, feet)
                || eye.distanceToSqr(Vec3.atCenterOf(blocker)) > 4.5 * 4.5) continue;
            double ticks = breakTimes.computeIfAbsent(blocker, this::estimateBreakTicks);
            if (ticks >= bestTicks) continue;
            var exposed = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.ANY, client.player) {
                @Override
                public VoxelShape getBlockShape(BlockState state, BlockGetter world, BlockPos pos) {
                    return pos.equals(blocker) ? Shapes.empty() : super.getBlockShape(state, world, pos);
                }
            });
            if (exposed.getType() == HitResult.Type.BLOCK && exposed.getBlockPos().equals(target)) {
                best = blocker;
                bestTicks = ticks;
            }
        }
        return best;
    }

    private void handleBlueprintStart(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange, 8 * 1024 * 1024)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error(failure.getMessage() == null ? "蓝图参数无效" : failure.getMessage())); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(startBlueprintResponse(body)); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法开始蓝图建造");
    }

    private JsonObject startBlueprintResponse(JsonObject body) {
        requireAtomicSafety();
        requireNoAtomicTask();
        if (blueprintTask != null && blueprintTask.active) throw new IllegalStateException("已有蓝图建造任务正在运行");
        if (miningTask != null && miningTask.isActive()) throw new IllegalStateException("挖矿任务正在运行，请先停止挖矿");
        if (followTask != null && followTask.isActive()) throw new IllegalStateException("跟随任务正在运行，请先停止跟随");
        requireDimension(body);
        if (!body.has("targets") || !body.get("targets").isJsonArray()) throw new IllegalArgumentException("targets 必须是数组");
        JsonArray rawTargets = body.getAsJsonArray("targets");
        if (rawTargets.isEmpty() || rawTargets.size() > 32_768) throw new IllegalArgumentException("targets 必须包含 1 到 32768 个目标");
        ArrayList<BlueprintTarget> targets = new ArrayList<>(rawTargets.size());
        for (var item : rawTargets) {
            if (!item.isJsonObject()) throw new IllegalArgumentException("targets 只能包含对象");
            JsonObject target = item.getAsJsonObject();
            BlockPos pos = requestBlockPosition(target);
            if (!target.has("blockId") || !target.get("blockId").isJsonPrimitive()) throw new IllegalArgumentException("目标缺少 blockId");
            String blockId = target.get("blockId").getAsString().trim().toLowerCase(Locale.ROOT);
            if (!blockId.matches("minecraft:[a-z0-9_./-]+")) throw new IllegalArgumentException("蓝图方块 ID 无效");
            String state = target.has("blockState") ? target.get("blockState").getAsString().trim().toLowerCase(Locale.ROOT) : blockId;
            if (state.length() > 512 || !(state.equals(blockId) || state.startsWith(blockId + "["))) throw new IllegalArgumentException("蓝图 blockState 无效");
            Map<String, String> properties = parseStateProperties(state);
            String half = properties.getOrDefault("half", properties.get("type"));
            var block = BuiltInRegistries.BLOCK.getValue(Identifier.parse(blockId));
            String itemId = Item.byBlock(block).builtInRegistryHolder().getRegisteredName();
            targets.add(new BlueprintTarget(pos, blockId, itemId, state, Map.copyOf(properties),
                "top".equals(half) || "bottom".equals(half) ? half : null));
        }
        targets.sort(Comparator.comparingInt((BlueprintTarget target) -> target.position.getY())
            .thenComparingInt(target -> target.position.getZ()).thenComparingInt(target -> target.position.getX()));
        boolean allowBreaking = treeFlag(body, "allowBreaking");
        boolean allowPartial = !body.has("allowPartial") || treeFlag(body, "allowPartial");
        prepareActionInventory(false);
        moveTask = null;
        blueprintTask = new BlueprintTask(targets, allowBreaking, allowPartial, client.level);
        scheduleBlueprint();
        return blueprintStatusResponse();
    }

    private void handleBlueprintStop(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("停止蓝图参数无效")); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            try {
                if (blueprintTask == null || !blueprintTask.id.equals(body.has("taskId") ? body.get("taskId").getAsString() : "")) throw new IllegalArgumentException("蓝图任务 ID 不匹配");
                finishBlueprint("cancelled", "蓝图建造已取消");
                result.complete(blueprintStatusResponse());
            } catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法停止蓝图建造");
    }

    private JsonObject blueprintStatusResponse() {
        JsonObject response = baseResponse();
        response.addProperty("status", blueprintTask == null ? "idle" : blueprintTask.state);
        if (blueprintTask != null) response.add("blueprint", blueprintTask.toJson());
        return response;
    }

    private void scheduleBlueprint() {
        BlueprintTask scheduled = blueprintTask;
        AtomicBoolean pending = new AtomicBoolean();
        if (blueprintTicker != null) blueprintTicker.cancel(false);
        blueprintTicker = miningExecutor.scheduleAtFixedRate(() -> {
            if (!pending.compareAndSet(false, true)) return;
            client.execute(() -> { try { if (blueprintTask == scheduled) tickBlueprint(); } finally { pending.set(false); } });
        }, 0, 100, TimeUnit.MILLISECONDS);
    }

    private void tickBlueprint() {
        BlueprintTask task = blueprintTask;
        if (task == null || !task.active) return;
        try {
            if (client.level != task.level) throw new IllegalStateException("世界已切换");
            if (tickSurvival()) return;
            requireAtomicSafety();
            prepareActionInventory(false);
            if (System.currentTimeMillis() - task.startedAt > 30 * 60_000L) { finishBlueprint("timeout", "蓝图建造超过 30 分钟"); return; }
            if (task.airPlacement != null) {
                if (System.currentTimeMillis() >= task.airPlacementDeadline) {
                    finishBlueprint("timeout", "未及时确认浮空方块的放置结果");
                    return;
                }
                if (!task.airPlacement.isDone()) return;
                var target = task.targets.get(task.cursor);
                if (task.airPlacement.join()) {
                    if (!client.level.isLoaded(target.position)) return;
                    var placed = client.level.getBlockState(target.position);
                    if (!matchesPlacementState(placed, target)) return;
                    task.placed++;
                    task.markComplete(placed);
                } else if (task.allowPartial) {
                    task.awaitingSupport++;
                    task.cursor++;
                } else {
                    finishBlueprint("blocked", "当前方块无法在该位置浮空放置：" + target.position.toShortString());
                    return;
                }
                task.airPlacement = null;
            }
            if (task.waitingAtomic) {
                if (atomicTask == null || !atomicTask.id.equals(task.operationId)) throw new IllegalStateException("蓝图操作状态丢失");
                if (atomicTask.active) {
                    if (atomicTask.pillar != null) {
                        task.state = atomicTask.state;
                        task.message = atomicTask.message;
                    }
                    return;
                }
                if ("air_rejected".equals(atomicTask.state) && task.allowPartial) {
                    task.remoteAirRejected = true;
                    task.waitingAtomic = false;
                    task.operationId = null;
                    task.scaffoldTargetIndex = -1;
                    return;
                }
                if (!"completed".equals(atomicTask.state)) { finishBlueprint("error", atomicTask.message); return; }
                BlueprintTarget target = task.targets.get(task.cursor);
                if (atomicTask.scaffoldTargets != null) {
                    // Elevated placements are counted as they are confirmed, before the scaffold is recovered.
                    task.scaffoldTargetIndex = -1;
                    task.cursor++;
                } else if (atomicTask.kind.equals("place")) {
                    var placed = client.level.getBlockState(target.position);
                    if (!matchesPlacementState(placed, target)) {
                        if (!task.allowPartial) {
                            finishBlueprint("error", "实测方块状态与蓝图不一致：" + target.position.toShortString()
                                + "，预期 " + target.blockState + "，实际 " + BlockStateParser.serialize(placed));
                            return;
                        }
                        task.awaitingState++;
                        task.cursor++;
                    } else {
                        task.placed++;
                        task.markComplete(placed);
                    }
                task.waitingAtomic = false; task.operationId = null;
                }
            }
            if (moveTask != null && moveTask.active) { tickMove(); return; }
            if (moveTask != null && !moveTask.active) {
                if (!"completed".equals(moveTask.state)) {
                    boolean movingToTarget = task.repositionedTarget == task.cursor || task.approachedTarget == task.cursor;
                    if (!task.allowPartial || !movingToTarget || !"stuck".equals(moveTask.state)) {
                        finishBlueprint(moveTask.state, moveTask.message); return;
                    }
                    task.awaitingAccess++;
                    task.cursor++;
                }
                moveTask = null;
            }
            for (int examined = 0; examined < 128; examined++) {
                task.cursor = task.completedTargets.nextClearBit(task.cursor);
                if (task.cursor >= task.targets.size()) {
                    refreshStairCorners(task);
                    if (task.completed == task.targets.size()) {
                        finishBlueprint("completed", "蓝图建造完成");
                    } else if (task.completedTargets.cardinality() > task.completedAtPassStart) {
                        task.startNextPass();
                    } else if (!task.allowPartial) {
                        finishBlueprint("blocked", "有楼梯的转角与蓝图不一致，剩余 " + task.pendingCorners + " 块");
                    } else {
                        finishBlueprint("partial", "剩余方块缺少材料、支撑、合适站位或方块状态待调整");
                    }
                    return;
                }
                BlueprintTarget target = task.targets.get(task.cursor);
                boolean loaded = client.level.isLoaded(target.position);
                var current = client.level.getBlockState(target.position);
                if (loaded && matchesPlacementState(current, target)) {
                    task.markComplete(current);
                    continue;
                }
                if (loaded && task.allowPartial && !task.allowBreaking
                    && current.getBlock().builtInRegistryHolder().getRegisteredName().equals(target.blockId)) {
                    task.awaitingState++;
                    task.cursor++;
                    continue;
                }
                if (findPlacementItem(target.itemId) < 0) {
                    if (!task.allowPartial) throw new IllegalStateException("背包中没有指定的放置物品");
                    task.missing.merge(target.itemId, 1, Integer::sum);
                    task.cursor++;
                    continue;
                }
                List<Direction> faces = loaded ? blueprintSupportFaces(target) : List.of();
                var feet = client.player.position();
                double horizontal = Math.hypot(target.position.getX() + 0.5 - feet.x, target.position.getZ() + 0.5 - feet.z);
                if ((!loaded || horizontal > FollowPathfinder.SEARCH_RADIUS) && task.approachedTarget != task.cursor) {
                    task.approachedTarget = task.cursor;
                    moveTask = new MoveTask(new BlockPos(target.position.getX(), client.player.blockPosition().getY(), target.position.getZ()),
                        2.5, client.level, feet);
                    moveTask.blueprintTaskId = task.id;
                    task.state = "moving";
                    task.message = "正在前往蓝图区块";
                    tickMove();
                    return;
                }
                if (loaded && faces.isEmpty() && current.isAir() && startBlueprintAirPlacement(task, target)) return;
                boolean directAir = loaded && faces.isEmpty() && current.isAir() && canTryBlueprintAirPlacement()
                    && canStayInAir(client.level, target.position, BuiltInRegistries.BLOCK.getValue(Identifier.parse(target.blockId)).defaultBlockState());
                if (!directAir && task.allowPartial && loaded && faces.isEmpty() && (current.canBeReplaced() || task.allowBreaking)) {
                    task.awaitingSupport++;
                    task.cursor++;
                    continue;
                }
                if (loaded && !current.isAir() && !current.canBeReplaced()) {
                    if (!task.allowBreaking) { finishBlueprint("blocked", "目标位置有不可替换方块：" + target.position.toShortString()); return; }
                    JsonObject request = new JsonObject(); request.addProperty("x", target.position.getX()); request.addProperty("y", target.position.getY()); request.addProperty("z", target.position.getZ()); request.addProperty("dimension", task.level.dimension().identifier().toString()); request.addProperty("expectedBlockId", current.getBlock().builtInRegistryHolder().getRegisteredName());
                    JsonObject started = breakBlockResponse(request);
                    atomicTask.blueprintTaskId = task.id;
                    task.waitingAtomic = true; task.operationId = started.getAsJsonObject("action").get("id").getAsString(); task.state = "clearing"; task.message = "正在清除蓝图目标位置的障碍"; return;
                }
                if (loaded && faces.isEmpty() && !directAir) {
                    finishBlueprint("blocked", "蓝图目标没有可用支撑：" + target.position.toShortString());
                    return;
                }
                var eye = client.player.getEyePosition();
                var placement = blueprintPlacementHit(target, faces, feet, eye);
                PillarAssist scaffold = null;
                if (placement == null) {
                    boolean canMove = task.repositionedTarget != task.cursor;
                    if (canMove && moveToBlueprintStand(target, faces, Map.of())) {
                        task.repositionedTarget = task.cursor;
                        return;
                    }
                    var materials = recoverableBlueprintScaffoldMaterials(feet);
                    var elevated = client.player.onGround() ? blueprintScaffold(target, faces, feet, eye, materials) : null;
                    if (elevated != null) {
                        placement = elevated.placement;
                        scaffold = elevated.scaffold;
                    } else {
                        if (canMove && !materials.isEmpty() && moveToBlueprintStand(target, faces, materials)) {
                            task.repositionedTarget = task.cursor;
                            return;
                        }
                        if (!task.allowPartial) {
                            finishBlueprint("blocked", "没有可操作的放置站位或可回收的垫脚材料：" + target.position.toShortString());
                            return;
                        }
                        task.awaitingAccess++;
                        task.cursor++;
                        return;
                    }
                }
                JsonObject request = new JsonObject();
                request.addProperty("x", target.position.getX());
                request.addProperty("y", target.position.getY());
                request.addProperty("z", target.position.getZ());
                request.addProperty("dimension", task.level.dimension().identifier().toString());
                request.addProperty("itemId", target.itemId);
                request.addProperty("face", placement.hit.getDirection().getName());
                request.addProperty("desiredState", target.blockState);
                placeBlockResponse(request, target, scaffold, placement.hit.getBlockPos().equals(target.position));
                atomicTask.blueprintTaskId = task.id;
                task.waitingAtomic = true;
                task.operationId = atomicTask.id;
                task.state = scaffold == null ? "placing" : "pillaring";
                task.message = scaffold == null ? "正在按蓝图状态放置方块" : "正在搭设临时垫块";
                return;
            }
        } catch (Throwable failure) { finishBlueprint("error", failure.getMessage() == null ? "蓝图建造失败" : failure.getMessage()); }
    }

    private boolean withinReach(BlockPos pos) {
        return client.player.getEyePosition().distanceToSqr(Vec3.atCenterOf(pos)) <= 4.5 * 4.5;
    }

    private List<Direction> blueprintSupportFaces(BlueprintTarget target) {
        boolean top = "top".equals(target.half);
        List<Direction> order = top
            ? List.of(Direction.DOWN, Direction.UP, Direction.NORTH, Direction.SOUTH, Direction.WEST, Direction.EAST)
            : List.of(Direction.UP, Direction.NORTH, Direction.SOUTH, Direction.WEST, Direction.EAST, Direction.DOWN);
        List<Direction> faces = new ArrayList<>();
        for (Direction face : order) {
            if (target.half != null && face == (top ? Direction.UP : Direction.DOWN)) continue;
            BlockPos supportPos = target.position.relative(face.getOpposite());
            if (!client.level.isLoaded(supportPos)) continue;
            var support = client.level.getBlockState(supportPos);
            if (!support.isAir() && support.getFluidState().isEmpty() && !support.canBeReplaced()
                && !support.getCollisionShape(client.level, supportPos).isEmpty()) faces.add(face);
        }
        return faces;
    }

    private List<Direction> blueprintScaffoldSupportFaces(BlueprintTarget target, PillarAssist pillar) {
        var faces = blueprintSupportFaces(target);
        if (pillar != null) {
            faces.removeIf(face -> pillar.placed.stream()
                .anyMatch(block -> block.position().equals(target.position.relative(face.getOpposite()))));
        }
        return faces;
    }

    private boolean continueScaffoldPlacement(AtomicTask action, BlockState actual) {
        var task = blueprintTask;
        if (task == null || !task.active || !action.id.equals(task.operationId)) return false;
        int index = task.scaffoldTargetIndex < 0 ? task.cursor : task.scaffoldTargetIndex;
        boolean matches = matchesPlacementState(actual, action.blueprintPlacement);
        if (!matches && !task.allowPartial) {
            var target = action.blueprintPlacement;
            finishAtomic("error", "实测方块状态与蓝图不一致：" + target.position.toShortString()
                + "，预期 " + target.blockState + "，实际 " + BlockStateParser.serialize(actual));
            return true;
        }

        action.pillar.targetChanged = true;
        Vec3 feet = client.player.position();
        Vec3 eye = client.player.getEyePosition();
        double reach = blueprintInteractionRange();
        if (matches) {
            task.markComplete(index, actual);
            task.placed++;
        } else if (index == task.cursor) {
            task.awaitingState++;
        }
        if (action.scaffoldTargets == null) action.scaffoldTargets = task.targetsWithinReach(eye, reach);
        if (!matches) action.scaffoldTargets.remove(Integer.valueOf(index));

        for (int candidate : action.scaffoldTargets) {
            if (task.completedTargets.get(candidate)) continue;
            BlueprintTarget target = task.targets.get(candidate);
            if (!client.level.isLoaded(target.position)) continue;
            BlockState current = client.level.getBlockState(target.position);
            if (matchesPlacementState(current, target)) {
                task.markComplete(candidate, current);
                continue;
            }
            if (!current.canBeReplaced()) continue;
            var faces = blueprintScaffoldSupportFaces(target, action.pillar);
            var placement = blueprintPlacementHit(target, faces, feet, eye);
            if (placement == null) continue;

            int slot = equipBlueprintItem(action, target.itemId);
            action.position = target.position;
            action.before = current.getBlock().builtInRegistryHolder().getRegisteredName();
            action.expected = target.blockId;
            action.itemId = target.itemId;
            action.desiredState = target.blockState;
            action.blueprintPlacement = target;
            action.blueprintAirPlacement = placement.hit.getBlockPos().equals(target.position);
            action.face = placement.hit.getDirection();
            action.selectedItem = inventoryItemJson(slot);
            task.scaffoldTargetIndex = candidate;
            action.sent = false;
            action.reselectAttempts = 0;
            action.changedAt = 0;
            action.actionStartedAt = System.currentTimeMillis();
            action.message = "正在同一垫脚站位连续放置";
            return true;
        }
        return false;
    }

    private boolean moveToBlueprintStand(BlueprintTarget target, List<Direction> faces, Map<String, Integer> materials) {
        var player = client.player;
        if (!player.onGround()) return false;
        var terrain = new FollowTerrain(false);
        var start = new FollowPathfinder.Point(player.blockPosition().getX(), player.getY(), player.blockPosition().getZ());
        var center = Vec3.atCenterOf(target.position);
        java.util.function.Predicate<FollowPathfinder.Point> canUseStand = point -> {
            Vec3 feet = new Vec3(point.centerX(), point.y(), point.centerZ());
            if (point.equals(start) && (!terrain.standable(feet.x, feet.y, feet.z)
                || !terrain.canMove(player.getX(), player.getY(), player.getZ(), feet.x, feet.y, feet.z))) return false;
            Vec3 eye = feet.add(0, player.getEyeHeight(), 0);
            return blueprintPlacementHit(target, faces, feet, eye) != null
                || blueprintScaffold(target, faces, feet, eye, materials) != null;
        };
        // A finished step or platform can bring the next layer into reach without a temporary column.
        var route = materials.isEmpty() && target.position.getY() > player.getY() + 1
            ? FollowPathfinder.find(terrain, start, center.x, center.y, center.z, blueprintInteractionRange(), point ->
                blueprintTask.targetPositions.contains(BlockPos.containing(point.centerX(), point.y() - 0.05, point.centerZ()))
                    && canUseStand.test(point))
            : null;
        if (route == null || !route.reachesTarget()) {
            route = FollowPathfinder.find(terrain, start, center.x, center.y, center.z, blueprintInteractionRange(), canUseStand);
        }
        if (!route.reachesTarget()) return false;
        var stand = route.steps().isEmpty() ? start : route.steps().getLast();
        moveTask = new MoveTask(new BlockPos(stand.x(), (int) Math.floor(stand.y()), stand.z()), 0, client.level, player.position());
        moveTask.oreCenter = true;
        moveTask.blueprintStand = true;
        moveTask.blueprintTaskId = blueprintTask.id;
        moveTask.standingY = stand.y();
        moveTask.waypoints.addAll(route.steps());
        moveTask.nextRepathAt = System.currentTimeMillis() + 750;
        blueprintTask.state = "moving";
        blueprintTask.message = "正在前往可放置或垫脚的施工站位";
        tickMove();
        return true;
    }

    private Map<String, Integer> recoverableBlueprintScaffoldMaterials(Vec3 feet) {
        var materials = pillarInventory();
        if (!client.player.isCreative()) {
            var position = BlockPos.containing(feet);
            materials.keySet().removeIf(material -> {
                var block = BuiltInRegistries.BLOCK.getValue(Identifier.parse(material));
                return !Double.isFinite(estimateBreakTicks(position, block.defaultBlockState()));
            });
        }
        return materials;
    }

    private BlueprintScaffold blueprintScaffold(BlueprintTarget target, List<Direction> faces, Vec3 feet, Vec3 eye,
                                               Map<String, Integer> materials) {
        var base = BlockPos.containing(feet);
        var center = Vec3.atCenterOf(target.position);
        double reach = blueprintInteractionRange();
        if (materials.isEmpty() || center.y <= feet.y + 1
            || Math.hypot(center.x - eye.x, center.z - eye.z) > reach + 0.5
            || center.y - eye.y > reach + PillarAssist.MAX_HEIGHT + 0.5
            || !safePillarBase(base, feet)) return null;
        for (int height = 1; height <= PillarAssist.MAX_HEIGHT; height++) {
            var landing = base.above(height);
            if (!safePillarStep(landing) || blueprintTask.targetPositions.contains(landing.below())) break;
            String material = PillarAssist.selectMaterial(materials, height, target.itemId);
            if (material == null) break;
            var column = new AABB(base.getX(), base.getY(), base.getZ(), base.getX() + 1, landing.getY(), base.getZ() + 1);
            var placement = blueprintPlacementHit(target, faces, feet.add(0, height, 0), eye.add(0, height, 0), column);
            if (placement != null) return new BlueprintScaffold(placement, new PillarAssist(base, height, material));
        }
        return null;
    }

    private BlueprintPlacement blueprintPlacementHit(BlueprintTarget target, List<Direction> faces, Vec3 feet, Vec3 eye) {
        return blueprintPlacementHit(target, faces, feet, eye, null);
    }

    private BlueprintPlacement blueprintPlacementHit(BlueprintTarget target, List<Direction> faces, Vec3 feet, Vec3 eye, AABB scaffold) {
        double reach = blueprintInteractionRange();
        if (new AABB(target.position).distanceToSqr(eye) > reach * reach) return null;
        Vec3 playerPosition = client.player.position();
        if (client.player.getBoundingBox().move(feet.subtract(playerPosition)).intersects(new AABB(target.position))) return null;
        int slot = findPlacementItem(target.itemId);
        if (slot < 0 || FOLLOW_HAZARDS.contains(target.blockId)) return null;
        ItemStack stack = client.player.getInventory().getItem(slot);
        if (faces.isEmpty() && canTryBlueprintAirPlacement()) {
            return blueprintAirHit(target, stack, eye, scaffold, reach);
        }
        CollisionContext context = CollisionContext.of(client.player);
        for (Direction face : faces) {
            BlockPos support = target.position.relative(face.getOpposite());
            VoxelShape outline = client.level.getBlockState(support).getShape(client.level, support, context);
            for (AABB box : outline.toAabbs()) {
                for (double u : PLACEMENT_FACE_SAMPLES) {
                    for (double v : PLACEMENT_FACE_SAMPLES) {
                        Vec3 aim = blueprintFacePoint(box, face, u, v).add(support.getX(), support.getY(), support.getZ());
                        var hit = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, client.player));
                        if (hit.getType() != HitResult.Type.BLOCK || !support.equals(hit.getBlockPos()) || hit.getDirection() != face) continue;
                        if (eye.distanceToSqr(hit.getLocation()) > reach * reach) continue;
                        if (scaffold != null && scaffold.clip(eye, hit.getLocation()).isPresent()) continue;
                        if (target.half != null && face.getAxis() != Direction.Axis.Y
                            && ("top".equals(target.half) != (hit.getLocation().y - support.getY() > 0.5))) continue;
                        var placement = predictBlueprintPlacement(target, stack, hit);
                        if (placement != null) return placement;
                    }
                }
            }
        }
        return null;
    }

    private boolean canTryBlueprintAirPlacement() {
        return client.getSingleplayerServer() == null && blueprintTask != null && blueprintTask.active
            && !blueprintTask.remoteAirRejected;
    }

    private BlueprintPlacement blueprintAirHit(BlueprintTarget target, ItemStack stack, Vec3 eye, AABB scaffold, double reach) {
        if (!client.level.isLoaded(target.position) || !client.level.getBlockState(target.position).isAir()
            || !client.level.getWorldBorder().isWithinBounds(target.position)) return null;
        Vec3 aim = Vec3.atCenterOf(target.position);
        if (eye.distanceToSqr(aim) > reach * reach || (scaffold != null && scaffold.clip(eye, aim).isPresent())
            || client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, client.player))
                .getType() != HitResult.Type.MISS) return null;

        for (Direction face : Direction.values()) {
            var predicted = predictBlueprintPlacement(target, stack, new BlockHitResult(aim, face, target.position, false));
            if (predicted != null) return predicted;
        }
        return null;
    }

    private double blueprintInteractionRange() {
        return Math.min(5.0, client.player.blockInteractionRange());
    }

    private static final double[] PLACEMENT_FACE_SAMPLES = {0.5, 0.2, 0.8};
    private static final float[] PLACEMENT_YAWS = {0, 90, 180, -90};
    private static final float[] PLACEMENT_PITCHES = {0, -90, 90};

    private BlueprintPlacement predictBlueprintPlacement(BlueprintTarget target, ItemStack stack, BlockHitResult hit) {
        if (!(stack.getItem() instanceof BlockItem item)) return null;
        var player = client.player;
        float yaw = player.getYRot(), pitch = player.getXRot();
        var context = new BlockPlaceContext(player, InteractionHand.MAIN_HAND, stack, hit);
        if (!context.getClickedPos().equals(target.position) || !context.canPlace()) return null;
        try {
            if (predictsBlueprintState(item, context, target)) return new BlueprintPlacement(hit, yaw, pitch);
            if (!target.properties.containsKey("facing")) return null;
            for (float candidatePitch : PLACEMENT_PITCHES) {
                player.setXRot(candidatePitch);
                for (float candidateYaw : PLACEMENT_YAWS) {
                    player.setYRot(candidateYaw);
                    if (predictsBlueprintState(item, context, target)) return new BlueprintPlacement(hit, candidateYaw, candidatePitch);
                }
            }
            return null;
        } finally {
            player.setYRot(yaw);
            player.setXRot(pitch);
        }
    }

    private boolean predictsBlueprintState(BlockItem item, BlockPlaceContext context, BlueprintTarget target) {
        BlockState predicted = ((BlockItemPlacementAccessor) item).controlme$getPlacementState(context);
        return predicted != null && matchesPlacementState(predicted, target)
            && (context.replacingClickedOnBlock()
                ? canStayInAir(client.level, target.position, predicted) : predicted.canSurvive(client.level, target.position));
    }

    private void refreshStairCorners(BlueprintTask task) {
        int pending = 0;
        for (int i = task.stairs.nextSetBit(0); i >= 0; i = task.stairs.nextSetBit(i + 1)) {
            BlueprintTarget target = task.targets.get(i);
            if (!client.level.isLoaded(target.position)
                || !matchesBlueprintState(client.level.getBlockState(target.position), target)) pending++;
        }
        task.pendingCorners = pending;
        task.completed = task.completedTargets.cardinality() - pending;
    }

    private static Vec3 blueprintFacePoint(AABB box, Direction face, double u, double v) {
        // Sample just inside the outline, so the ray crosses the shape's real face.
        return switch (face) {
            case EAST, WEST -> new Vec3(face == Direction.EAST ? box.maxX - 0.0001 : box.minX + 0.0001,
                box.minY + u * (box.maxY - box.minY), box.minZ + v * (box.maxZ - box.minZ));
            case UP, DOWN -> new Vec3(box.minX + u * (box.maxX - box.minX),
                face == Direction.UP ? box.maxY - 0.0001 : box.minY + 0.0001, box.minZ + v * (box.maxZ - box.minZ));
            case NORTH, SOUTH -> new Vec3(box.minX + u * (box.maxX - box.minX), box.minY + v * (box.maxY - box.minY),
                face == Direction.SOUTH ? box.maxZ - 0.0001 : box.minZ + 0.0001);
        };
    }

    private boolean startBlueprintAirPlacement(BlueprintTask task, BlueprintTarget target) {
        var server = client.getSingleplayerServer();
        if (server == null || !client.player.isCreative()) return false;
        var playerId = client.player.getUUID();
        var dimension = task.level.dimension();
        var result = new CompletableFuture<Boolean>();
        task.airPlacement = result;
        task.airPlacementDeadline = System.currentTimeMillis() + 5_000;
        task.state = "placing";
        task.message = "正在放置浮空方块";
        server.execute(() -> {
            try {
                synchronized (task) {
                    if (!task.active) {
                        result.complete(false);
                        return;
                    }
                    var owner = server.getSingleplayerProfile();
                    var player = server.getPlayerList().getPlayer(playerId);
                    if (owner == null || !owner.id().equals(playerId) || player == null
                        || !player.isCreative() || !player.isAlive() || !player.level().dimension().equals(dimension)) {
                        result.complete(false);
                        return;
                    }
                    var level = player.level();
                    var position = target.position;
                    if (!level.isLoaded(position) || !level.isInWorldBounds(position) || !level.getWorldBorder().isWithinBounds(position)
                        || !level.getBlockState(position).isAir() || player.getBoundingBox().intersects(new AABB(position))) {
                        result.complete(false);
                        return;
                    }
                    result.complete(placeAirBlock(level, player, target));
                }
            } catch (Exception error) {
                result.completeExceptionally(error);
            }
        });
        return true;
    }

    private boolean placeAirBlock(net.minecraft.server.level.ServerLevel level, net.minecraft.server.level.ServerPlayer player,
                                  BlueprintTarget target) throws com.mojang.brigadier.exceptions.CommandSyntaxException {
        var blocks = level.registryAccess().lookupOrThrow(Registries.BLOCK);
        var state = BlockStateParser.parseForBlock(blocks, target.blockState, false).blockState();
        if (!matchesBlueprintState(state, target) || !canStayInAir(level, target.position, state)
            || !level.isUnobstructed(state, target.position, CollisionContext.empty())) return false;
        var inventory = player.getInventory();
        for (int slot = 0; slot < 36; slot++) {
            var stack = inventory.getItem(slot);
            if (!stack.isEmpty() && stack.getItem() instanceof BlockItem item
                && stack.getItem().builtInRegistryHolder().getRegisteredName().equals(target.itemId)
                && item.getBlock() == state.getBlock()) {
                return level.setBlock(target.position, state, Block.UPDATE_ALL);
            }
        }
        return false;
    }

    private static boolean canStayInAir(LevelReader level, BlockPos pos, BlockState state) {
        return !state.isAir() && !FOLLOW_HAZARDS.contains(state.getBlock().builtInRegistryHolder().getRegisteredName())
            && state.getFluidState().isEmpty() && state.canSurvive(level, pos)
            && (!(state.getBlock() instanceof FallingBlock) || !FallingBlock.isFree(level.getBlockState(pos.below())));
    }

    private void finishBlueprint(String state, String message) {
        if (blueprintTask == null || !blueprintTask.active) return;
        synchronized (blueprintTask) {
            blueprintTask.active = false; blueprintTask.state = state; blueprintTask.message = message;
        }
        if (blueprintTicker != null) { blueprintTicker.cancel(false); blueprintTicker = null; }
        if (moveTask != null && moveTask.active) finishMove("cancelled", "蓝图任务结束");
        if (atomicTask != null && atomicTask.active) finishAtomic("cancelled", "蓝图任务结束");
        releaseMoveInput();
    }

    private void handleBlockBreak(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("破坏方块参数无效")); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(breakBlockResponse(body)); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法破坏方块");
    }

    private void handleBlockPlace(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("放置方块参数无效")); return; }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            if (result.isDone()) return;
            try { result.complete(placeBlockResponse(body)); }
            catch (Throwable failure) { result.completeExceptionally(failure); }
        });
        respondOnFuture(exchange, result, "无法放置方块");
    }

    private void respondOnFuture(HttpExchange exchange, CompletableFuture<JsonObject> result, String fallback) throws IOException {
        try {
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException failure) {
            result.cancel(false);
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception failure) {
            Throwable cause = failure instanceof java.util.concurrent.ExecutionException && failure.getCause() != null
                ? failure.getCause() : failure;
            respond(exchange, 400, error(cause.getMessage() == null ? fallback : cause.getMessage()));
        }
    }

    private void requireAtomicWorld() {
        if (client.player == null || client.level == null || client.gameMode == null) throw new IllegalStateException("Minecraft 尚未进入世界");
    }

    private void requireNoAtomicTask() {
        if (autoEat.isActive()) throw new IllegalStateException(autoEat.message());
        if (combat.isActive()) throw new IllegalStateException("战斗正在运行，请先停止战斗");
        if (crafting != null && crafting.isActive()) throw new IllegalStateException("合成任务正在运行，请先停止合成");
        if (atomicTask != null && atomicTask.active) throw new IllegalStateException("方块操作正在运行，请先停止");
        if (moveTask != null && moveTask.active) throw new IllegalStateException("移动任务正在运行，请先停止");
    }

    private void requireAtomicSafety() {
        requireAtomicWorld();
        if (client.player.isSpectator() || !client.player.isAlive()) throw new IllegalStateException("玩家当前不能执行方块操作");
        if (client.player.getHealth() <= 6.0F || client.player.getFoodData().getFoodLevel() <= 6) throw new IllegalStateException("玩家生命或饥饿值过低，已拒绝方块操作");
        if (client.player.isInLava() || client.player.isPassenger() || client.player.getAbilities().flying) throw new IllegalStateException("玩家当前处于不安全状态");
        if (miningTask != null && miningTask.isActive()) throw new IllegalStateException("挖矿任务正在运行，请先停止任务");
        if (followTask != null && followTask.isActive()) throw new IllegalStateException("跟随任务正在运行，请先停止任务");
        if (crafting != null && crafting.isActive()) throw new IllegalStateException("合成任务正在运行，请先停止合成");
    }

    private BlockPos requestBlockPosition(JsonObject body) {
        if (body == null || !body.has("x") || !body.has("y") || !body.has("z")) throw new IllegalArgumentException("必须提供 x、y、z 坐标");
        if (!body.get("x").isJsonPrimitive() || !body.get("y").isJsonPrimitive() || !body.get("z").isJsonPrimitive()
            || !body.getAsJsonPrimitive("x").isNumber() || !body.getAsJsonPrimitive("y").isNumber() || !body.getAsJsonPrimitive("z").isNumber()) {
            throw new IllegalArgumentException("x、y、z 必须是数字");
        }
        double x = body.get("x").getAsDouble();
        double y = body.get("y").getAsDouble();
        double z = body.get("z").getAsDouble();
        if (!Double.isFinite(x) || !Double.isFinite(y) || !Double.isFinite(z)
            || x != Math.rint(x) || y != Math.rint(y) || z != Math.rint(z)) throw new IllegalArgumentException("x、y、z 必须是整数");
        if (x < -30_000_000 || x > 30_000_000 || z < -30_000_000 || z > 30_000_000 || y < -64 || y > 320) {
            throw new IllegalArgumentException("坐标超出允许范围");
        }
        return new BlockPos((int) x, (int) y, (int) z);
    }

    private void requireBlockDistance(BlockPos pos, double maxDistance) {
        double distance = Math.sqrt(client.player.distanceToSqr(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5));
        if (!Double.isFinite(distance) || distance > maxDistance) throw new IllegalArgumentException("目标方块距离过远，最大允许距离为 " + maxDistance + " 格");
    }

    private JsonObject blockPositionJsonWithDistance(BlockPos pos) {
        JsonObject json = MiningTask.blockPositionJson(pos);
        json.addProperty("distance", Math.sqrt(client.player.distanceToSqr(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5)));
        return json;
    }

    private JsonObject scanBlocksResponse(JsonObject body) {
        requireAtomicWorld();
        validateAtomicBody(body, Set.of("x", "y", "z", "radius", "verticalRadius", "maxResults", "blocks", "treeOnly"), Set.of());
        boolean treeOnly = treeFlag(body, "treeOnly");
        for (String name : List.of("radius", "verticalRadius", "maxResults")) {
            if (body.has(name) && (!body.get(name).isJsonPrimitive() || !body.getAsJsonPrimitive(name).isNumber()
                || !Double.isFinite(body.get(name).getAsDouble()) || body.get(name).getAsDouble() != Math.rint(body.get(name).getAsDouble()))) throw new IllegalArgumentException(name + " 必须是整数");
        }
        int radius = integerField(body, "radius", 1, 64, 8);
        int verticalRadius = integerField(body, "verticalRadius", 1, 32, Math.min(radius, 16));
        int maxResults = integerField(body, "maxResults", 1, 256, 32);
        if (body.has("radius") && (body.get("radius").getAsDouble() < 1 || body.get("radius").getAsDouble() > 64)
            || body.has("verticalRadius") && (body.get("verticalRadius").getAsDouble() < 1 || body.get("verticalRadius").getAsDouble() > 32)
            || body.has("maxResults") && (body.get("maxResults").getAsDouble() < 1 || body.get("maxResults").getAsDouble() > 256)) throw new IllegalArgumentException("扫描范围或结果数量超限");
        Set<String> filters = new HashSet<>();
        if (body.has("blocks")) {
            if (!body.get("blocks").isJsonArray() || body.getAsJsonArray("blocks").size() < 1 || body.getAsJsonArray("blocks").size() > 16) throw new IllegalArgumentException("blocks 必须包含 1 到 16 个方块 ID");
            for (var item : body.getAsJsonArray("blocks")) {
                if (!item.isJsonPrimitive() || !item.getAsJsonPrimitive().isString()) throw new IllegalArgumentException("blocks 只能包含字符串");
                String id = item.getAsString().trim().toLowerCase(Locale.ROOT);
                if (!id.matches("minecraft:[a-z0-9_./-]+")) throw new IllegalArgumentException("方块 ID 无效");
                filters.add(id);
            }
        }
        BlockPos center = body.has("x") || body.has("y") || body.has("z") ? requestBlockPosition(body) : client.player.blockPosition();
        requireBlockDistance(center, 64.0);
        JsonArray blocks = new JsonArray();
        List<BlockPos> candidates = new ArrayList<>();
        for (int y = -verticalRadius; y <= verticalRadius; y++) for (int x = -radius; x <= radius; x++) for (int z = -radius; z <= radius; z++) {
            BlockPos pos = center.offset(x, y, z);
            if (!client.level.isLoaded(pos)) continue;
            var state = client.level.getBlockState(pos);
            if (state.isAir()) continue;
            String id = state.getBlock().builtInRegistryHolder().getRegisteredName();
            if (!filters.isEmpty() && !filters.contains(id)) continue;
            candidates.add(pos);
        }
        candidates.sort(Comparator.comparingDouble(pos -> client.player.distanceToSqr(pos.getX() + 0.5, pos.getY() + 0.5, pos.getZ() + 0.5)));
        Map<BlockPos, Boolean> treeChecks = new HashMap<>();
        int inspected = 0;
        for (BlockPos pos : candidates) {
            if (blocks.size() >= maxResults) break;
            if (treeOnly && ++inspected > maxResults * 4) break;
            if (treeOnly && !hasTreeCanopy(pos, treeChecks)) continue;
            var state = client.level.getBlockState(pos);
            boolean visible = visibleHit(pos) != null;
            boolean inReach = withinInteractionReach(pos);
            JsonObject item = blockPositionJsonWithDistance(pos);
            item.addProperty("blockId", state.getBlock().builtInRegistryHolder().getRegisteredName());
            item.addProperty("loaded", true);
            item.addProperty("visible", visible);
            item.addProperty("inReach", inReach);
            if (treeOnly) item.addProperty("treeCandidate", true);
            if (!visible && inReach && state.is(BlockTags.LOGS)) {
                BlockPos leaf = leafObstruction(pos);
                if (leaf != null) {
                    JsonObject obstruction = blockPositionJsonWithDistance(leaf);
                    obstruction.addProperty("blockId", client.level.getBlockState(leaf).getBlock().builtInRegistryHolder().getRegisteredName());
                    item.add("leafObstruction", obstruction);
                }
            }
            blocks.add(item);
        }
        JsonObject response = baseResponse();
        response.add("center", MiningTask.blockPositionJson(center));
        response.addProperty("radius", radius);
        response.addProperty("verticalRadius", verticalRadius);
        response.addProperty("dimension", client.level.dimension().identifier().toString());
        response.addProperty("maxResults", maxResults);
        response.add("blocks", blocks);
        response.addProperty("matchedCount", candidates.size());
        response.addProperty("truncated", candidates.size() > maxResults);
        if (treeOnly) response.addProperty("treeOnly", true);
        return response;
    }

    /** Exact, bounded world inspection used by backend blueprint diffing. */
    private JsonObject inspectBlocksResponse(JsonObject body) {
        requireAtomicWorld();
        validateAtomicBody(body, Set.of("dimension", "positions"), Set.of("dimension", "positions"));
        requireDimension(body);
        JsonArray requested = body.getAsJsonArray("positions");
        if (requested.size() < 1 || requested.size() > 512) throw new IllegalArgumentException("positions 必须包含 1 到 512 个坐标");
        JsonArray blocks = new JsonArray();
        for (var item : requested) {
            if (!item.isJsonObject()) throw new IllegalArgumentException("positions 只能包含坐标对象");
            BlockPos pos = requestBlockPosition(item.getAsJsonObject());
            JsonObject block = new JsonObject();
            block.add("position", MiningTask.blockPositionJson(pos));
            boolean loaded = client.level.isLoaded(pos);
            block.addProperty("loaded", loaded);
            if (!loaded) {
                block.addProperty("blockId", "minecraft:unloaded");
                block.addProperty("air", false);
                block.addProperty("replaceable", false);
                blocks.add(block);
                continue;
            }
            var state = client.level.getBlockState(pos);
            block.addProperty("blockId", state.getBlock().builtInRegistryHolder().getRegisteredName());
            block.addProperty("blockState", BlockStateParser.serialize(state));
            block.addProperty("air", state.isAir());
            block.addProperty("replaceable", state.canBeReplaced());
            block.addProperty("collision", !state.getCollisionShape(client.level, pos).isEmpty());
            blocks.add(block);
        }
        JsonObject response = baseResponse();
        response.addProperty("dimension", client.level.dimension().identifier().toString());
        response.add("blocks", blocks);
        return response;
    }

    private void requireAtomicActionAvailable() {
        requireAtomicSafety();
        requireNoAtomicTask();
    }

    private PillarAssist planPillar(BlockPos target, Direction face, String reservedItem) {
        var player = client.player;
        if (!player.onGround()) return null;
        int height = pillarHeight(target, face, player.position(), player.getEyePosition());
        if (height == 0) return null;
        String material = PillarAssist.selectMaterial(pillarInventory(), height, reservedItem);
        if (material == null) throw new IllegalStateException("垫高高缺少足够的低价值临时方块，需要 " + height + " 块");
        return new PillarAssist(player.blockPosition(), height, material);
    }

    private Map<String, Integer> pillarInventory() {
        Map<String, Integer> materials = new HashMap<>();
        var inventory = client.player.getInventory();
        for (int slot = 0; slot < 36; slot++) {
            var stack = inventory.getItem(slot);
            String material = stack.getItem().builtInRegistryHolder().getRegisteredName();
            if (PillarAssist.MATERIALS.contains(material)) materials.merge(material, stack.getCount(), Integer::sum);
        }
        return materials;
    }

    private int pillarHeight(BlockPos target, Direction face, Vec3 feet, Vec3 eye) {
        var base = BlockPos.containing(feet);
        var center = Vec3.atCenterOf(target);
        if (eye.distanceToSqr(center) <= 4.5 * 4.5 || target.getY() + 0.5 <= eye.y
                || Math.hypot(center.x - eye.x, center.z - eye.z) > 4.5 || center.y - eye.y > 4.5 + PillarAssist.MAX_HEIGHT
                || !safePillarBase(base, feet)) return 0;
        for (int height = 1; height <= PillarAssist.MAX_HEIGHT; height++) {
            BlockPos landing = base.above(height);
            if (!safePillarStep(landing)) return 0;
            if (target.getX() == base.getX() && target.getZ() == base.getZ() && target.getY() < landing.getY() + 2) return 0;
            Vec3 raisedEye = eye.add(0, height, 0);
            if (raisedEye.distanceToSqr(Vec3.atCenterOf(target)) > 4.5 * 4.5) continue;
            if (face == null ? visibleHit(target, raisedEye) == null : placementHit(target, face, raisedEye) == null) continue;
            if (blueprintTask != null && blueprintTask.active) {
                int top = landing.getY();
                if (blueprintTask.targets.stream().anyMatch(entry -> entry.position.getX() == base.getX()
                        && entry.position.getZ() == base.getZ() && entry.position.getY() >= base.getY() && entry.position.getY() < top)) return 0;
            }
            return height;
        }
        return 0;
    }

    private boolean safePillarBase(BlockPos base, Vec3 feet) {
        return Math.abs(base.getY() - feet.y) <= 0.05 && centeredOnPillar(base, feet)
            && fullPillarSupport(base.below()) && pillarAir(base) && pillarAir(base.above());
    }

    private boolean safePillarStep(BlockPos landing) {
        return landing.getY() < client.level.getMaxY() && pillarAir(landing) && pillarAir(landing.above());
    }

    private boolean centeredOnPillar(BlockPos base) {
        return centeredOnPillar(base, client.player.position());
    }

    private PillarAssist confirmOrePillar(BlockPos target, com.google.gson.JsonElement quote) {
        if (quote.isJsonNull()) {
            if (withinReach(target)) return null;
        } else if (quote.isJsonObject()) {
            var request = quote.getAsJsonObject();
            var quotedHeight = request.get("height");
            var quotedMaterial = request.get("material");
            if (request.size() != 2 || quotedHeight == null || !quotedHeight.isJsonPrimitive()
                    || !quotedHeight.getAsJsonPrimitive().isNumber() || quotedMaterial == null
                    || !quotedMaterial.isJsonPrimitive() || !quotedMaterial.getAsJsonPrimitive().isString()) {
                throw new IllegalArgumentException("寻矿垫高报价格式无效");
            }
            var player = client.player;
            int height = player.onGround() ? pillarHeight(target, null, player.position(), player.getEyePosition()) : 0;
            if (height > 0 && height == quotedHeight.getAsDouble()) {
                String material = PillarAssist.selectMaterial(pillarInventory(), height, null);
                if (material != null && material.equals(quotedMaterial.getAsString())) {
                    return new PillarAssist(player.blockPosition(), height, material);
                }
            }
        } else {
            throw new IllegalArgumentException("寻矿垫高报价格式无效");
        }
        throw new IllegalStateException("寻矿垫高报价已变化");
    }

    private static boolean centeredOnPillar(BlockPos base, Vec3 feet) {
        return Math.abs(feet.x - (base.getX() + 0.5)) <= 0.18
            && Math.abs(feet.z - (base.getZ() + 0.5)) <= 0.18;
    }

    private boolean pillarAir(BlockPos pos) {
        return client.level.isLoaded(pos) && client.level.getBlockState(pos).isAir();
    }

    private boolean fullPillarSupport(BlockPos pos) {
        if (!client.level.isLoaded(pos)) return false;
        var state = client.level.getBlockState(pos);
        return state.getFluidState().isEmpty() && !state.hasBlockEntity()
            && !FOLLOW_HAZARDS.contains(state.getBlock().builtInRegistryHolder().getRegisteredName())
            && Block.isShapeFullBlock(state.getCollisionShape(client.level, pos));
    }

    private BlockHitResult placementHit(BlockPos target, Direction face, Vec3 eye) {
        BlockPos support = target.relative(face.getOpposite());
        if (!client.level.isLoaded(support)) return null;
        Vec3 offset = new Vec3(face.getStepX(), face.getStepY(), face.getStepZ());
        Vec3 center = Vec3.atCenterOf(support);
        var hit = client.level.clip(new ClipContext(eye, center.add(offset.scale(0.499)),
            ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, client.player));
        if (hit.getType() != HitResult.Type.BLOCK || !hit.getBlockPos().equals(support) || hit.getDirection() != face) return null;
        return new BlockHitResult(center.add(offset.scale(0.5)), face, support, false);
    }

    private int bestBreakSlot(BlockPos pos, BlockState state) {
        int chosen = breakSlot(pos, state, false);
        if (chosen < 0) throw new IllegalStateException("背包中没有能正确采集目标的工具");
        return chosen;
    }

    private int breakSlot(BlockPos pos, BlockState state, boolean matchingTool) {
        double speed = -1;
        int chosen = -1;
        for (int slot = 0; slot < 36; slot++) {
            var stack = client.player.getInventory().getItem(slot);
            if (stack.isBroken() || !stack.canDestroyBlock(state, client.level, pos, client.player)
                || (state.requiresCorrectToolForDrops() && !stack.isCorrectToolForDrops(state))) continue;
            double candidate = stack.getDestroySpeed(state);
            if (matchingTool && !matchesMiningTool(state, candidate)) continue;
            if (candidate > speed) { speed = candidate; chosen = slot; }
        }
        return chosen;
    }

    private boolean matchesMiningTool(BlockState state, double speed) {
        return speed > 1 || !(state.is(BlockTags.MINEABLE_WITH_PICKAXE) || state.is(BlockTags.MINEABLE_WITH_SHOVEL)
            || state.is(BlockTags.MINEABLE_WITH_AXE) || state.is(BlockTags.MINEABLE_WITH_HOE));
    }

    private JsonObject breakBlockResponse(JsonObject body) {
        requireAtomicActionAvailable();
        validateAtomicBody(body, Set.of("x", "y", "z", "dimension", "expectedBlockId", "naturalLeaf", "allowThroughWallMining", "safeOreOpening", "stairLanding", "oreDescentTarget", "pickupOpening", "directOpening", "orePillar", "treeHarvest"), Set.of("x", "y", "z", "dimension", "expectedBlockId"));
        if (body.has("naturalLeaf") && (!body.get("naturalLeaf").isJsonPrimitive() || !body.getAsJsonPrimitive("naturalLeaf").isBoolean())) {
            throw new IllegalArgumentException("naturalLeaf 必须是布尔值");
        }
        boolean naturalLeaf = body.has("naturalLeaf") && body.get("naturalLeaf").getAsBoolean();
        boolean treeHarvest = treeFlag(body, "treeHarvest");
        if (body.has("safeOreOpening") && (!body.get("safeOreOpening").isJsonPrimitive() || !body.getAsJsonPrimitive("safeOreOpening").isBoolean())) {
            throw new IllegalArgumentException("safeOreOpening 必须是布尔值");
        }
        boolean oreOpening = body.has("safeOreOpening") && body.get("safeOreOpening").getAsBoolean();
        BlockPos stairLanding = body.has("stairLanding") ? requestBlockPosition(body.getAsJsonObject("stairLanding")) : null;
        BlockPos descentTarget = body.has("oreDescentTarget") ? requestBlockPosition(body.getAsJsonObject("oreDescentTarget")) : null;
        JsonObject pickup = body.has("pickupOpening") ? body.getAsJsonObject("pickupOpening") : null;
        if (pickup != null) validateAtomicBody(pickup, Set.of("entityId", "landing"), Set.of("entityId", "landing"));
        int pickupEntity = pickup == null ? 0 : integerField(pickup, "entityId", 1, Integer.MAX_VALUE, 0);
        BlockPos pickupLanding = pickup == null ? null : requestBlockPosition(pickup.getAsJsonObject("landing"));
        JsonObject direct = body.has("directOpening") ? body.getAsJsonObject("directOpening") : null;
        if (direct != null) {
            validateAtomicBody(direct, Set.of("landing", "target"), Set.of("landing", "target"));
            if (naturalLeaf || treeHarvest || oreOpening || descentTarget != null || pickup != null || body.has("orePillar")) {
                throw new IllegalArgumentException("暴力挖矿开路不能与其他挖掘辅助同时使用");
            }
        }
        BlockPos directLanding = direct == null ? null : requestBlockPosition(direct.getAsJsonObject("landing"));
        BlockPos directTarget = direct == null ? null : requestBlockPosition(direct.getAsJsonObject("target"));
        if (stairLanding != null && !oreOpening) throw new IllegalArgumentException("下行台阶只能用于寻矿开路");
        if (descentTarget != null && (naturalLeaf || treeHarvest || oreOpening || body.has("orePillar"))) {
            throw new IllegalArgumentException("逐格下挖不能与其他挖掘辅助同时使用");
        }
        if (body.has("orePillar") && (naturalLeaf || oreOpening)) throw new IllegalArgumentException("清理遮挡时不能使用寻矿垫高报价");
        if (pickup != null && (naturalLeaf || treeHarvest || oreOpening || descentTarget != null || body.has("orePillar"))) {
            throw new IllegalArgumentException("拾取开路不能与其他挖掘辅助同时使用");
        }
        boolean allowThroughWallMining = readThroughWallMining(body) && !naturalLeaf && !oreOpening && descentTarget == null && pickup == null && direct == null;
        requireDimension(body);
        BlockPos pos = requestBlockPosition(body);
        PillarAssist pillar = body.has("orePillar") ? confirmOrePillar(pos, body.get("orePillar"))
            : !naturalLeaf && !oreOpening && descentTarget == null && pickup == null && direct == null ? planPillar(pos, null, null) : null;
        if (pillar == null) requireInteractionReach(pos);
        if (!client.level.isLoaded(pos)) throw new IllegalStateException("目标区块尚未加载");
        var state = client.level.getBlockState(pos);
        String blockId = state.getBlock().builtInRegistryHolder().getRegisteredName();
        if (state.isAir()) throw new IllegalStateException("目标位置是空气");
        if (!body.has("expectedBlockId") || !blockId.equals(body.get("expectedBlockId").getAsString())) throw new IllegalStateException("目标方块已变化，请重新扫描");
        if (treeHarvest && !hasTreeCanopy(pos, new HashMap<>())) throw new IllegalStateException("目标方块已变化，无法确认活树树冠");
        if (naturalLeaf && !isNaturalLeaf(state)) throw new IllegalStateException("目标方块已变化，不再是天然树叶");
        if (oreOpening && !(stairLanding == null ? safeOreOpening(pos, client.player.position()) : safeStairOpening(pos, stairLanding))) {
            throw new IllegalStateException("开路方块已不符合安全条件");
        }
        if (state.getDestroySpeed(client.level, pos) < 0) throw new IllegalStateException("目标方块不可破坏");
        if (direct != null) {
            if (!safeDirectOpening(pos, directLanding, directTarget)) throw new IllegalStateException("暴力挖矿开路已不符合安全条件");
        } else if (pickup != null) {
            if (!safePickupOpening(pos, pickupEntity, pickupLanding)) throw new IllegalStateException("拾取开路已不符合安全条件");
        } else if (descentTarget != null) {
            if (!safeOreDescent(pos, descentTarget)) throw new IllegalStateException("下挖落点已不符合安全条件");
        } else if (supportsPlayer(pos, client.player.position())) {
            throw new IllegalStateException("禁止挖掘脚下支撑方块");
        }
        BlockHitResult hit = visibleHit(pos);
        if (pillar == null && hit == null && !allowThroughWallMining) throw new IllegalStateException("目标方块被遮挡");
        int chosen = direct != null ? breakSlot(pos, state, true) : bestBreakSlot(pos, state);
        if (chosen < 0) throw new IllegalStateException("背包中没有能正确采集目标的工具");
        prepareActionInventory(false);
        equipAtomicSlot(chosen);
        atomicTask = new AtomicTask("break", pos, blockId, client.level);
        atomicTask.pillar = pillar;
        atomicTask.naturalLeaf = naturalLeaf;
        atomicTask.treeHarvest = treeHarvest;
        atomicTask.safeOreOpening = oreOpening;
        atomicTask.stairLanding = stairLanding;
        atomicTask.oreDescentTarget = descentTarget;
        atomicTask.pickupEntity = pickupEntity;
        atomicTask.pickupLanding = pickupLanding;
        atomicTask.pickupDescent = pickupLanding != null && pickupLanding.equals(client.player.blockPosition().below());
        atomicTask.directLanding = directLanding;
        atomicTask.directTarget = directTarget;
        atomicTask.directDescent = directLanding != null && directLanding.equals(client.player.blockPosition().below());
        atomicTask.allowThroughWallMining = allowThroughWallMining;
        atomicTask.selectedItem = inventoryItemJson(client.player.getInventory().getSelectedSlot());
        scheduleAtomic();
        return atomicStatusResponse();
    }

    private boolean safeDirectOpening(BlockPos pos, BlockPos landing, BlockPos target) {
        var from = client.player.blockPosition();
        var feet = client.player.position();
        var tools = new HashMap<BlockPos, Boolean>();
        if (!descentReady() || from.distSqr(target) > 32 * 32
                || pos.equals(target) || !directOreTarget(target, tools)
                || !new FollowTerrain(false).standable(feet.x, feet.y, feet.z)
                || (landing.equals(from.below()) && !insideDescentColumn(from, feet))) return false;
        var blocks = directOreBlocks(from, landing, feet, tools);
        return blocks != null && blocks.contains(pos) && !blocks.contains(target);
    }

    private boolean safePickupOpening(BlockPos pos, int entityId, BlockPos landing) {
        var item = pickupItem(entityId);
        var blocks = item == null ? null : pickupBlockers(item, landing);
        return blocks != null && blocks.contains(pos);
    }

    private void requireDimension(JsonObject body) {
        if (!body.has("dimension") || !client.level.dimension().identifier().toString().equals(body.get("dimension").getAsString())) {
            throw new IllegalArgumentException("维度不匹配，请重新观察后提供 dimension");
        }
    }

    private void validateAtomicBody(JsonObject body, Set<String> allowed, Set<String> required) {
        for (String key : body.keySet()) if (!allowed.contains(key)) throw new IllegalArgumentException("不支持的参数：" + key);
        for (String key : required) if (!body.has(key)) throw new IllegalArgumentException("缺少参数：" + key);
        for (String key : List.of("dimension", "expectedBlockId", "itemId", "face")) {
            if (body.has(key) && (!body.get(key).isJsonPrimitive() || !body.getAsJsonPrimitive(key).isString()
                || body.get(key).getAsString().length() > 128)) throw new IllegalArgumentException(key + " 必须是有效字符串");
        }
        if (body.has("distance") && (!body.get("distance").isJsonPrimitive() || !body.getAsJsonPrimitive("distance").isNumber())) throw new IllegalArgumentException("distance 必须是数字");
    }

    private void requireInteractionReach(BlockPos pos) {
        if (!withinInteractionReach(pos)) throw new IllegalStateException("方块超出 4.5 格交互距离");
    }

    private static boolean readThroughWallMining(JsonObject body) {
        if (!body.has("allowThroughWallMining")) return false;
        var value = body.get("allowThroughWallMining");
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isBoolean()) {
            throw new IllegalArgumentException("穿墙挖掘开关必须是布尔值");
        }
        return value.getAsBoolean();
    }

    private boolean withinInteractionReach(BlockPos pos) {
        return client.player.getEyePosition().distanceToSqr(Vec3.atCenterOf(pos)) <= 4.5 * 4.5;
    }

    private static boolean isNaturalLeaf(BlockState state) {
        return state.is(BlockTags.LEAVES) && state.hasProperty(BlockStateProperties.PERSISTENT)
            && !state.getValue(BlockStateProperties.PERSISTENT);
    }

    private static boolean treeFlag(JsonObject body, String name) {
        var value = body.get(name);
        if (value == null) return false;
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isBoolean()) throw new IllegalArgumentException(name + " 必须是布尔值");
        return value.getAsBoolean();
    }

    private boolean uprightTreeLog(BlockPos pos, BlockState species) {
        if (!client.level.isLoaded(pos)) return false;
        var state = client.level.getBlockState(pos);
        return state.is(species.getBlock()) && state.hasProperty(BlockStateProperties.AXIS)
            && state.getValue(BlockStateProperties.AXIS) == Direction.Axis.Y;
    }

    private boolean hasTreeCanopy(BlockPos pos, Map<BlockPos, Boolean> cache) {
        if (cache.containsKey(pos)) return cache.get(pos);
        var species = client.level.getBlockState(pos);
        String id = species.getBlock().builtInRegistryHolder().getRegisteredName();
        if (!species.is(BlockTags.LOGS) || !id.endsWith("_log") || !uprightTreeLog(pos, species)) return false;
        BlockPos base = pos;
        for (int step = 0; step < 32 && uprightTreeLog(base.below(), species); step++) base = base.below();
        BlockPos top = pos;
        for (int step = 0; step < 32 && uprightTreeLog(top.above(), species); step++) top = top.above();
        var root = base.below();
        boolean rooted = client.level.isLoaded(root) && client.level.getBlockState(root).is(BlockTags.DIRT);
        if (!rooted && id.equals("minecraft:mangrove_log") && client.level.isLoaded(root)) {
            String ground = client.level.getBlockState(root).getBlock().builtInRegistryHolder().getRegisteredName();
            rooted = Set.of("minecraft:mud", "minecraft:mangrove_roots", "minecraft:muddy_mangrove_roots").contains(ground);
        }
        boolean structural = false;
        for (int y = base.getY(); rooted && y <= top.getY() && !structural; y++) {
            var trunk = new BlockPos(base.getX(), y, base.getZ());
            for (Direction side : Direction.Plane.HORIZONTAL) {
                var neighbor = trunk.relative(side);
                if (!client.level.isLoaded(neighbor) || client.level.getBlockState(neighbor).is(BlockTags.PLANKS)) {
                    structural = true;
                    break;
                }
            }
        }
        boolean qualifies = rooted && !structural && naturalCanopyNear(top, id);
        for (int y = base.getY(); y <= top.getY(); y++) cache.put(new BlockPos(base.getX(), y, base.getZ()), qualifies);
        return qualifies;
    }

    private boolean naturalCanopyNear(BlockPos top, String logId) {
        String leaves = logId.substring(0, logId.length() - 4) + "_leaves";
        int matches = 0;
        for (int height = 0; height <= 4; height++) {
            for (int dx = -2; dx <= 2; dx++) for (int dz = -2; dz <= 2; dz++) {
                if (Math.abs(dx) + Math.abs(dz) > 3) continue;
                BlockPos pos = top.offset(dx, height, dz);
                if (!client.level.isLoaded(pos)) continue;
                var state = client.level.getBlockState(pos);
                if (!isNaturalLeaf(state)) continue;
                String id = state.getBlock().builtInRegistryHolder().getRegisteredName();
                if ((id.equals(leaves) || (logId.equals("minecraft:oak_log")
                        && (id.equals("minecraft:azalea_leaves") || id.equals("minecraft:flowering_azalea_leaves")))) && ++matches >= 2) return true;
            }
        }
        return false;
    }

    private BlockPos leafObstruction(BlockPos target) {
        Vec3 eye = client.player.getEyePosition();
        Vec3 center = Vec3.atCenterOf(target);
        for (Direction direction : Direction.values()) {
            Vec3 aim = center.add(direction.getStepX() * 0.499, direction.getStepY() * 0.499, direction.getStepZ() * 0.499);
            var firstHit = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, client.player));
            if (firstHit.getType() != HitResult.Type.BLOCK) continue;
            BlockPos leaf = firstHit.getBlockPos();
            if (!client.level.isLoaded(leaf) || !isNaturalLeaf(client.level.getBlockState(leaf)) || !withinInteractionReach(leaf)) continue;
            var throughLeaves = client.level.clip(new ClipContext(eye, aim, ClipContext.Block.OUTLINE, ClipContext.Fluid.NONE, client.player) {
                @Override
                public VoxelShape getBlockShape(BlockState state, BlockGetter world, BlockPos pos) {
                    return isNaturalLeaf(state) ? Shapes.empty() : super.getBlockShape(state, world, pos);
                }
            });
            if (throughLeaves.getType() == HitResult.Type.BLOCK && throughLeaves.getBlockPos().equals(target) && visibleHit(leaf) != null) {
                return leaf;
            }
        }
        return null;
    }

    private BlockHitResult visibleHit(BlockPos pos) {
        return visibleHit(pos, client.player.getEyePosition());
    }

    private BlockHitResult visibleHit(BlockPos pos, Vec3 eye) {
        Vec3 center = Vec3.atCenterOf(pos);
        // Test exposed faces; a center-only ray incorrectly rejects partially exposed blocks.
        for (Direction direction : Direction.values()) {
            Vec3 aim = center.add(direction.getStepX() * 0.499, direction.getStepY() * 0.499, direction.getStepZ() * 0.499);
            var hit = client.level.clip(new net.minecraft.world.level.ClipContext(eye, aim,
                net.minecraft.world.level.ClipContext.Block.OUTLINE, net.minecraft.world.level.ClipContext.Fluid.NONE, client.player));
            if (hit.getType() == net.minecraft.world.phys.HitResult.Type.BLOCK && hit.getBlockPos().equals(pos)) return hit;
        }
        return null;
    }

    private int equipAtomicSlot(int slot) {
        var inventory = client.player.getInventory();
        if (slot >= 9) {
            var source = client.player.inventoryMenu.findSlot(inventory, slot);
            if (source.isEmpty()) throw new IllegalStateException("无法定位物品槽位");
            String id = inventory.getItem(slot).getItem().builtInRegistryHolder().getRegisteredName();
            int destination = inventory.getSelectedSlot();
            client.gameMode.handleContainerInput(client.player.inventoryMenu.containerId, source.getAsInt(), destination, ContainerInput.SWAP, client.player);
            if (!id.equals(inventory.getItem(destination).getItem().builtInRegistryHolder().getRegisteredName())) throw new IllegalStateException("物品交换失败");
            slot = destination;
        }
        inventory.setSelectedSlot(slot);
        client.player.connection.send(new ServerboundSetCarriedItemPacket(slot));
        return slot;
    }

    private int equipBlueprintItem(AtomicTask action, String itemId) {
        var inventory = client.player.getInventory();
        int slot = inventory.getSelectedSlot();
        var held = inventory.getItem(slot);
        // Match the current stack first so repeated placement needs no inventory swap.
        if (!held.isEmpty() && held.getItem() instanceof BlockItem
            && itemId.equals(held.getItem().builtInRegistryHolder().getRegisteredName())) {
            action.placementReadyAt = System.currentTimeMillis() + 50;
            return slot;
        }
        int source = findPlacementItem(itemId);
        slot = selectPlaceableItem(itemId);
        action.placementReadyAt = System.currentTimeMillis() + (source >= 9 ? 150 : 100);
        return slot;
    }

    private long blueprintPlacementConfirmationMs() {
        if (client.getSingleplayerServer() != null) return 150;
        var playerInfo = client.player.connection.getPlayerInfo(client.player.getUUID());
        return playerInfo == null || playerInfo.getLatency() <= 0
            ? 350 : Math.max(150L, playerInfo.getLatency() + 100L);
    }

    private void scheduleAtomic() {
        AtomicTask scheduled = atomicTask;
        AtomicBoolean pending = new AtomicBoolean();
        if (atomicTicker != null) atomicTicker.cancel(false);
        atomicTicker = miningExecutor.scheduleAtFixedRate(() -> {
            if (!pending.compareAndSet(false, true)) return;
            client.execute(() -> {
                try { if (atomicTask == scheduled) tickAtomic(); }
                finally { pending.set(false); }
            });
        }, 50, 50, TimeUnit.MILLISECONDS);
    }

    private void tickAtomic() {
        AtomicTask task = atomicTask;
        if (task == null || !task.active) return;
        try {
            if (client.level != task.level) throw new IllegalStateException("世界已切换");
            if (tickSurvival()) return;
            requireAtomicSafety();
            prepareActionInventory(false);
            if (task.pillar != null && task.pillar.phase != PillarAssist.Phase.WORK) {
                tickPillar(task);
                return;
            }
            if (task.pillar != null && task.blueprintPlacement != null) {
                var top = task.pillar.placed.peek();
                if (top == null || !client.player.onGround() || !centeredOnPillar(task.pillar.base)
                    || Math.abs(client.player.getY() - top.position().getY() - 1) > 0.08
                    || !client.level.getBlockState(top.position()).equals(top.state())) {
                    throw new IllegalStateException("垫脚站位已变化");
                }
            }
            if (task.blueprintPlacement == null) requireInteractionReach(task.position);
            long elapsed = System.currentTimeMillis() - task.actionStartedAt;
            if (elapsed > 20_000) { finishAtomic("timeout", "方块操作超时"); return; }
            var state = client.level.getBlockState(task.position);
            String current = state.getBlock().builtInRegistryHolder().getRegisteredName();
            if (task.kind.equals("break") && !current.equals(task.before)) {
                if (!state.isAir()) throw new IllegalStateException("挖掘目标被替换，请重新扫描");
                if (task.changedAt == 0) task.changedAt = System.currentTimeMillis();
                if (task.oreDescentTarget != null || task.pickupDescent || task.directDescent) {
                    if (!dryOreOpening(task.position) || !safeDescentLanding(task.position, client.player.position(), Set.of())) {
                        throw new IllegalStateException("下挖落点已不符合安全条件");
                    }
                    if (!client.player.onGround() || Math.abs(client.player.getY() - task.position.getY()) > 0.05) return;
                }
                if (System.currentTimeMillis() - task.changedAt >= 350) finishAtomic("completed", "客户端已读回目标方块消失");
                return;
            }
            if (task.kind.equals("place")) {
                boolean blueprint = task.blueprintPlacement != null;
                long now = System.currentTimeMillis();
                boolean confirmed = !task.blueprintAirPlacement || !hasPendingBlockPrediction(task.position);
                if (task.sent && confirmed && current.equals(task.expected)) {
                    if (task.changedAt == 0) task.changedAt = now;
                    if (now - task.changedAt >= (blueprint ? task.placementConfirmationMs : 350)) {
                        if (task.pillar != null && task.blueprintPlacement != null && continueScaffoldPlacement(task, state)) return;
                        finishAtomic("completed", "客户端已读回放置结果");
                    }
                } else if (task.sent) {
                    task.changedAt = 0;
                    boolean timedOut = blueprint
                        ? now - task.placementSentAt > Math.max(2150L, task.placementConfirmationMs + 1000L)
                        : elapsed > 2500;
                    if (timedOut) {
                        finishAtomic(task.blueprintAirPlacement ? "air_rejected" : "error",
                            task.blueprintAirPlacement ? "服务器未确认浮空放置" : "放置后未读回预期方块");
                    }
                }
                else if (blueprint ? now >= task.placementReadyAt : elapsed >= 350) {
                    if (!current.equals(task.before)) throw new IllegalStateException("放置目标已变化");
                    if (!client.player.getMainHandItem().getItem().builtInRegistryHolder().getRegisteredName().equals(task.itemId)) {
                        if (task.blueprintPlacement == null || task.reselectAttempts >= 2) {
                            throw new IllegalStateException("手持物品已变化");
                        }
                        task.reselectAttempts++;
                        task.selectedItem = inventoryItemJson(equipBlueprintItem(task, task.itemId));
                        task.actionStartedAt = System.currentTimeMillis();
                        return;
                    }
                    var planned = task.blueprintPlacement == null ? null : blueprintPlacementHit(task.blueprintPlacement,
                            task.blueprintAirPlacement ? List.of() : blueprintScaffoldSupportFaces(task.blueprintPlacement, task.pillar),
                            client.player.position(), client.player.getEyePosition());
                    var hit = task.blueprintPlacement == null
                        ? placementHit(task.position, task.face, client.player.getEyePosition())
                        : planned == null ? null : planned.hit;
                    if (hit == null) throw new IllegalStateException(task.blueprintPlacement == null
                        ? "放置面被遮挡" : "当前无法按蓝图状态放置：" + task.position.toShortString());
                    if (!client.level.getBlockState(task.position).canBeReplaced()) throw new IllegalStateException("目标不可替换");
                    if (client.player.getBoundingBox().intersects(new AABB(task.position))) throw new IllegalStateException("禁止在玩家身体内放置方块");
                    if (planned == null) {
                        orientForDesiredState(task);
                    } else {
                        var player = client.player;
                        player.setYRot(planned.yaw);
                        player.setXRot(planned.pitch);
                        player.connection.send(new ServerboundMovePlayerPacket.Rot(planned.yaw, planned.pitch,
                            player.onGround(), player.horizontalCollision));
                    }
                    var interaction = client.gameMode.useItemOn(client.player, InteractionHand.MAIN_HAND, hit);
                    task.sent = true;
                    task.placementSentAt = System.currentTimeMillis();
                    if (blueprint) task.placementConfirmationMs = blueprintPlacementConfirmationMs();
                    if (!interaction.consumesAction()) {
                        finishAtomic(task.blueprintAirPlacement ? "air_rejected" : "error",
                            task.blueprintAirPlacement ? "浮空放置未被接受" : "游戏拒绝放置方块");
                    }
                }
                return;
            }
            task.changedAt = 0;
            if (task.directLanding != null && !safeDirectOpening(task.position, task.directLanding, task.directTarget)) {
                throw new IllegalStateException("暴力挖矿开路已不符合安全条件");
            }
            if (task.pickupLanding != null && !safePickupOpening(task.position, task.pickupEntity, task.pickupLanding)) {
                throw new IllegalStateException("拾取开路已不符合安全条件");
            }
            if (task.oreDescentTarget != null && !safeOreDescent(task.position, task.oreDescentTarget)) {
                throw new IllegalStateException("下挖落点已不符合安全条件");
            }
            if (task.safeOreOpening && !(task.stairLanding == null ? safeOreOpening(task.position, client.player.position())
                    : safeStairOpening(task.position, task.stairLanding))) {
                throw new IllegalStateException("开路方块已不符合安全条件");
            }
            if (task.naturalLeaf && !isNaturalLeaf(state)) {
                finishAtomic("cancelled", "目标方块已变化，不再是天然树叶");
                return;
            }
            if (task.treeHarvest && !hasTreeCanopy(task.position, new HashMap<>())) {
                finishAtomic("cancelled", "目标方块已变化，无法确认活树树冠");
                return;
            }
            if (elapsed < 350) return;
            var held = client.player.getMainHandItem();
            if (held.isBroken() || !held.canDestroyBlock(state, client.level, task.position, client.player)
                || (task.directLanding != null && !matchesMiningTool(state, held.getDestroySpeed(state)))
                || (state.requiresCorrectToolForDrops() && !held.isCorrectToolForDrops(state))) throw new IllegalStateException("工具已变化或损坏");
            BlockHitResult hit = visibleHit(task.position);
            Direction face;
            if (hit == null) {
                if (!task.allowThroughWallMining) throw new IllegalStateException("挖掘目标被遮挡");
                Vec3 towardPlayer = client.player.getEyePosition().subtract(Vec3.atCenterOf(task.position));
                face = Direction.getApproximateNearest((float) towardPlayer.x, (float) towardPlayer.y, (float) towardPlayer.z);
            } else {
                face = hit.getDirection();
            }
            if (!task.sent) client.gameMode.startDestroyBlock(task.position, face);
            else client.gameMode.continueDestroyBlock(task.position, face);
            task.sent = true;
            PlayerSwing.attack(client.player);
        } catch (Throwable failure) {
            if (task.pillar != null && task.pillar.cleaning()) settleAtomic("safety_stop", failure.getMessage());
            else finishAtomic("safety_stop", failure.getMessage());
        }
    }

    private boolean hasPendingBlockPrediction(BlockPos position) {
        var handler = ((ClientLevelPredictionAccessor) client.level).controlme$getBlockStatePredictionHandler();
        return ((BlockPredictionAccessor) handler).controlme$getServerVerifiedStates().containsKey(position.asLong());
    }

    private void tickPillar(AtomicTask task) {
        var pillar = task.pillar;
        var player = client.player;
        long now = System.currentTimeMillis();
        if (!centeredOnPillar(pillar.base)) throw new IllegalStateException("玩家已离开垫高位置");
        long phaseStartedAt = pillar.cleaning() ? pillar.cleanupStartedAt : task.startedAt;
        if (now - phaseStartedAt > PillarAssist.ACTION_TIMEOUT_MS) {
            if (pillar.cleaning()) settleAtomic("timeout", "垫高回收超时");
            else finishAtomic("timeout", "垫高操作超时");
            return;
        }
        if (pillar.phaseAt != 0 && now - pillar.phaseAt > PillarAssist.STEP_TIMEOUT_MS) {
            if (pillar.cleaning()) settleAtomic("timeout", "未能确认垫块回收或落地");
            else if (pillar.pending != null) settleAtomic("timeout", "未能确认临时方块和落点");
            else finishAtomic("timeout", "垫高未能完成跳跃");
            return;
        }
        switch (pillar.phase) {
            case READY -> {
                BlockPos next = pillar.nextBlock();
                var lastPlaced = pillar.placed.peek();
                if (!player.onGround() || Math.abs(player.getY() - next.getY()) > 0.08
                        || !fullPillarSupport(next.below()) || !pillarAir(next) || !pillarAir(next.above()) || !pillarAir(next.above(2))
                        || lastPlaced != null && !client.level.getBlockState(lastPlaced.position()).equals(lastPlaced.state())) {
                    throw new IllegalStateException("垫高位置已不安全");
                }
                selectPlaceableItem(pillar.material);
                player.setSprinting(false);
                player.jumpFromGround();
                pillar.phase(PillarAssist.Phase.JUMPING, now);
                task.state = "pillaring";
                task.message = "正在跳放临时垫块";
            }
            case JUMPING -> {
                BlockPos next = pillar.nextBlock();
                if (player.getY() > next.getY() + 1.01 && !player.getBoundingBox().intersects(new AABB(next))) {
                    if (!pillarAir(next) || !fullPillarSupport(next.below())) throw new IllegalStateException("垫块位置已变化");
                    if (!pillar.material.equals(player.getMainHandItem().getItem().builtInRegistryHolder().getRegisteredName())) {
                        throw new IllegalStateException("手持的垫脚材料已变化");
                    }
                    var hit = placementHit(next, Direction.UP, player.getEyePosition());
                    if (hit == null) throw new IllegalStateException("垫脚支撑面被遮挡");
                    if (!client.gameMode.useItemOn(player, InteractionHand.MAIN_HAND, hit).consumesAction()) {
                        throw new IllegalStateException("游戏拒绝放置垫块");
                    }
                    PlayerSwing.interact(player);
                    pillar.pending = next;
                    pillar.phase(PillarAssist.Phase.LANDED, now);
                } else if (now - pillar.phaseAt > 300 && player.onGround()) {
                    throw new IllegalStateException("未能跳到足够高度");
                }
            }
            case LANDED -> {
                BlockPos pending = pillar.pending;
                if (!client.level.isLoaded(pending)) throw new IllegalStateException("待确认垫块所在区块已卸载");
                var state = client.level.getBlockState(pending);
                if (now - pillar.phaseAt < 350 || !player.onGround()) return;
                if (!pillar.material.equals(state.getBlock().builtInRegistryHolder().getRegisteredName())
                        || Math.abs(player.getY() - pending.getY() - 1) > 0.08) {
                    if (!state.isAir()) {
                        settleAtomic("safety_stop", "未能确认垫块属于本次任务");
                        return;
                    }
                    pillar.pending = null;
                    throw new IllegalStateException("未确认成功放置垫块");
                }
                pillar.placed.push(new PillarAssist.Placed(pending, state));
                pillar.pending = null;
                if (pillar.cleaning()) {
                    pillar.phase(PillarAssist.Phase.REMOVE, now);
                } else if (pillar.placed.size() < pillar.height) {
                    pillar.phase(PillarAssist.Phase.READY, now);
                } else {
                    if (!client.level.isLoaded(task.position) || !client.level.getBlockState(task.position).getBlock()
                            .builtInRegistryHolder().getRegisteredName().equals(task.before)) throw new IllegalStateException("高处目标方块已变化");
                    if (task.kind.equals("break")) equipAtomicSlot(bestBreakSlot(task.position, client.level.getBlockState(task.position)));
                    else if (task.blueprintPlacement != null) equipBlueprintItem(task, task.itemId);
                    else selectPlaceableItem(task.itemId);
                    task.selectedItem = inventoryItemJson(player.getInventory().getSelectedSlot());
                    pillar.phase(PillarAssist.Phase.WORK, now);
                    task.actionStartedAt = now;
                    task.state = "running";
                    task.message = "正在处理高处目标方块";
                }
            }
            case REMOVE -> {
                var placed = pillar.placed.peek();
                if (placed == null) {
                    settleAtomic(pillar.terminalState, pillar.terminalMessage);
                    return;
                }
                BlockPos pos = placed.position();
                if (!client.level.isLoaded(pos) || !fullPillarSupport(pos.below())) throw new IllegalStateException("下一层落点不安全");
                if (pillar.removing && pillarAir(pos)) {
                    pillar.removing = false;
                    pillar.phase(PillarAssist.Phase.DESCEND, now);
                    return;
                }
                if (!player.onGround()) return;
                if (Math.abs(player.getY() - pos.getY() - 1) > 0.08) throw new IllegalStateException("回收位置或下一层落点不安全");
                if (!client.level.getBlockState(pos).equals(placed.state())) throw new IllegalStateException("垫块已变化，停止回收");
                var hit = visibleHit(pos);
                if (hit == null) throw new IllegalStateException("垫块不可见，停止回收");
                if (!pillar.removing) {
                    if (!player.isCreative()) equipAtomicSlot(bestBreakSlot(pos, placed.state()));
                    client.gameMode.startDestroyBlock(pos, hit.getDirection());
                    pillar.removing = true;
                } else {
                    client.gameMode.continueDestroyBlock(pos, hit.getDirection());
                }
                PlayerSwing.attack(player);
                if (pillarAir(pos)) {
                    pillar.removing = false;
                    pillar.phase(PillarAssist.Phase.DESCEND, now);
                }
            }
            case DESCEND -> {
                BlockPos pos = pillar.placed.peek().position();
                if (!pillarAir(pos) || !fullPillarSupport(pos.below())) throw new IllegalStateException("垫块回收后落点已变化");
                if (now - pillar.phaseAt >= 350 && player.onGround() && Math.abs(player.getY() - pos.getY()) <= 0.08) {
                    pillar.placed.pop();
                    pillar.phase(PillarAssist.Phase.REMOVE, now);
                }
            }
            case WORK -> throw new IllegalStateException("垫高状态无效");
        }
    }

    private void finishAtomic(String state, String message) {
        if (atomicTask == null || !atomicTask.active) return;
        var pillar = atomicTask.pillar;
        if (pillar != null) {
            if (pillar.cleaning()) return;
            if (!pillar.placed.isEmpty() || pillar.pending != null) {
                if (client.gameMode != null) client.gameMode.stopDestroyBlock();
                pillar.targetChanged = pillar.targetChanged || state.equals("completed");
                pillar.terminalState = state;
                pillar.terminalMessage = message;
                pillar.cleanupStartedAt = System.currentTimeMillis();
                if (pillar.pending == null) pillar.phase(PillarAssist.Phase.REMOVE, pillar.cleanupStartedAt);
                atomicTask.state = "recovering_scaffold";
                atomicTask.message = "正在逐层回收临时垫块";
                return;
            }
        }
        settleAtomic(state, message);
    }

    private void settleAtomic(String state, String message) {
        atomicTask.active = false;
        atomicTask.state = state;
        var pillar = atomicTask.pillar;
        if (pillar != null && (!pillar.placed.isEmpty() || pillar.pending != null)) {
            message = (message == null ? "操作未完成" : message) + "；有临时垫块尚未确认回收";
        }
        atomicTask.message = message;
        if (client.gameMode != null) client.gameMode.stopDestroyBlock();
        if (atomicTicker != null) { atomicTicker.cancel(false); atomicTicker = null; }
    }

    private Map<String, String> parseStateProperties(String state) {
        Map<String, String> result = new HashMap<>();
        int open = state == null ? -1 : state.indexOf('[');
        if (open < 0 || !state.endsWith("]")) return result;
        String contents = state.substring(open + 1, state.length() - 1);
        if (contents.isBlank()) return result;
        for (String part : contents.split(",")) {
            int equals = part.indexOf('=');
            if (equals > 0) result.put(part.substring(0, equals).trim().toLowerCase(Locale.ROOT), part.substring(equals + 1).trim().toLowerCase(Locale.ROOT));
        }
        return result;
    }

    @SuppressWarnings({"rawtypes", "unchecked"})
    private String propertyValue(BlockState state, String name) {
        for (var property : state.getProperties()) {
            if (!property.getName().equals(name)) continue;
            return String.valueOf(state.getValue(property)).toLowerCase(Locale.ROOT);
        }
        return null;
    }

    private boolean matchesBlueprintState(BlockState state, BlueprintTarget target) {
        return matchesBlueprintState(state, target, false);
    }

    private boolean matchesPlacementState(BlockState state, BlueprintTarget target) {
        return matchesBlueprintState(state, target, true);
    }

    private boolean matchesBlueprintState(BlockState state, BlueprintTarget target, boolean placing) {
        if (!state.getBlock().builtInRegistryHolder().getRegisteredName().equals(target.blockId)) return false;
        for (var entry : target.properties.entrySet()) {
            if (placing && state.getBlock() instanceof StairBlock && entry.getKey().equals("shape")) continue;
            String actual = propertyValue(state, entry.getKey());
            if (actual == null || !actual.equals(entry.getValue())) return false;
        }
        return true;
    }

    private void orientForDesiredState(AtomicTask task) {
        if (task.desiredState == null || client.player == null) return;
        Map<String, String> properties = parseStateProperties(task.desiredState);
        String facing = properties.get("facing");
        if (facing == null) {
            String axis = properties.get("axis");
            facing = "x".equals(axis) ? "east" : "z".equals(axis) ? "south" : null;
        }
        if (facing != null) {
            float yaw = switch (facing) {
                case "north" -> 180.0F;
                case "east" -> -90.0F;
                case "west" -> 90.0F;
                default -> 0.0F;
            };
            client.player.setYRot(yaw);
        }
    }

    private JsonObject atomicStatusResponse() {
        JsonObject response = baseResponse();
        response.addProperty("status", atomicTask == null ? "idle" : atomicTask.state);
        if (atomicTask != null) response.add("action", atomicTask.toJson());
        return response;
    }

    private Direction parseDirection(JsonObject body) {
        String raw = body.has("face") ? body.get("face").getAsString().trim().toLowerCase(Locale.ROOT) : "up";
        return switch (raw) {
            case "up" -> Direction.UP;
            case "down" -> Direction.DOWN;
            case "north" -> Direction.NORTH;
            case "south" -> Direction.SOUTH;
            case "east" -> Direction.EAST;
            case "west" -> Direction.WEST;
            default -> throw new IllegalArgumentException("face 必须是 up、down、north、south、east 或 west");
        };
    }

    private int findPlacementItem(String requestedId) {
        var inventory = client.player.getInventory();
        for (int slot = 0; slot < 36; slot++) {
            var stack = inventory.getItem(slot);
            if (!stack.isEmpty() && requestedId.equals(stack.getItem().builtInRegistryHolder().getRegisteredName())) return slot;
        }
        return -1;
    }

    private int selectPlaceableItem(String requestedId) {
        var inventory = client.player.getInventory();
        int chosen = inventory.getSelectedSlot();
        if (requestedId != null && !requestedId.isBlank()) {
            if (!requestedId.matches("minecraft:[a-z0-9_./-]+")) throw new IllegalArgumentException("itemId 无效");
            chosen = findPlacementItem(requestedId);
            if (chosen < 0) throw new IllegalStateException("背包中没有指定的放置物品");
        }
        var stack = inventory.getItem(chosen);
        if (stack.isEmpty() || !(stack.getItem() instanceof net.minecraft.world.item.BlockItem)) throw new IllegalStateException("主手没有可放置方块");
        return equipAtomicSlot(chosen);
    }

    private JsonObject placeBlockResponse(JsonObject body) {
        return placeBlockResponse(body, null, null, false);
    }

    private JsonObject placeBlockResponse(JsonObject body, BlueprintTarget blueprintTarget, PillarAssist scaffold, boolean airPlacement) {
        requireAtomicActionAvailable();
        validateAtomicBody(body, Set.of("x", "y", "z", "dimension", "itemId", "face", "desiredState"), Set.of("x", "y", "z", "dimension", "itemId"));
        requireDimension(body);
        BlockPos target = requestBlockPosition(body);
        if (!client.level.isLoaded(target)) throw new IllegalStateException("目标区块尚未加载");
        Direction face = parseDirection(body);
        BlockPos support = target.relative(face.getOpposite());
        if (!client.level.getBlockState(target).canBeReplaced()) throw new IllegalStateException("目标位置已有不可替换方块");
        if (!airPlacement && client.level.getBlockState(support).isAir()) throw new IllegalStateException("放置面没有相邻支撑方块");
        String requestedId = body.has("itemId") ? body.get("itemId").getAsString().trim().toLowerCase(Locale.ROOT) : null;
        PillarAssist pillar = blueprintTarget == null ? planPillar(target, face, requestedId) : scaffold;
        if (pillar == null && blueprintTarget == null) requireInteractionReach(target);
        prepareActionInventory(false);
        var action = new AtomicTask("place", target, client.level.getBlockState(target).getBlock().builtInRegistryHolder().getRegisteredName(), client.level);
        int slot = blueprintTarget == null ? selectPlaceableItem(requestedId) : equipBlueprintItem(action, requestedId);
        String itemId = client.player.getInventory().getItem(slot).getItem().builtInRegistryHolder().getRegisteredName();
        var blockItem = (net.minecraft.world.item.BlockItem) client.player.getMainHandItem().getItem();
        if (FOLLOW_HAZARDS.contains(blockItem.getBlock().builtInRegistryHolder().getRegisteredName())) throw new IllegalStateException("禁止自动放置危险方块");
        if (client.player.getBoundingBox().intersects(new AABB(target))) throw new IllegalStateException("禁止在玩家身体内放置方块");
        action.pillar = pillar;
        action.blueprintPlacement = blueprintTarget;
        action.blueprintAirPlacement = airPlacement;
        action.face = face;
        action.itemId = itemId;
        action.expected = blueprintTarget == null ? blockItem.getBlock().builtInRegistryHolder().getRegisteredName() : blueprintTarget.blockId;
        if (body.has("desiredState")) {
            String desired = body.get("desiredState").getAsString().trim().toLowerCase(Locale.ROOT);
            if (desired.length() > 512 || !(desired.equals(action.expected) || desired.startsWith(action.expected + "["))) throw new IllegalArgumentException("desiredState 与 itemId 不匹配");
            action.desiredState = desired;
        }
        action.selectedItem = inventoryItemJson(slot);
        atomicTask = action;
        scheduleAtomic();
        return atomicStatusResponse();
    }

    private void handleMoveStart(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) { respond(exchange, 405, error("只支持 POST")); return; }
        final JsonObject body;
        try { body = JsonParser.parseString(readBody(exchange)).getAsJsonObject(); }
        catch (Exception failure) { respond(exchange, 400, error("移动参数无效")); return; }
        followRequest(exchange, "POST", () -> {
            requireAtomicActionAvailable();
            validateAtomicBody(body, Set.of("x", "y", "z", "dimension", "distance", "oreCenter", "standingY"), Set.of("x", "y", "z", "dimension"));
            requireDimension(body);
            String unsafe = followSafetyReason();
            if (unsafe != null) throw new IllegalStateException(unsafe);
            BlockPos pos = requestBlockPosition(body);
            requireBlockDistance(pos, 32);
            if (!client.level.isLoaded(pos)) throw new IllegalStateException("目标区块尚未加载");
            double distance = numberField(body, "distance", 0.5, 3, 1);
            boolean oreCenter = treeFlag(body, "oreCenter");
            if (body.has("standingY") && !oreCenter) throw new IllegalArgumentException("standingY 只能用于精确站位");
            double standingY = numberField(body, "standingY", pos.getY(), Math.nextDown((double) pos.getY() + 1), pos.getY());
            prepareActionInventory(false);
            moveTask = new MoveTask(pos, distance, client.level, client.player.position());
            moveTask.oreCenter = oreCenter;
            moveTask.standingY = standingY;
            AtomicBoolean pending = new AtomicBoolean();
            MoveTask scheduled = moveTask;
            if (moveTicker != null) moveTicker.cancel(false);
            moveTicker = miningExecutor.scheduleAtFixedRate(() -> {
                if (!pending.compareAndSet(false, true)) return;
                client.execute(() -> {
                    try { if (moveTask == scheduled) tickMove(); }
                    finally { pending.set(false); }
                });
            }, 100, oreCenter ? 50 : 100, TimeUnit.MILLISECONDS);
            return moveStatusResponse();
        });
    }

    private void tickMove() {
        MoveTask task = moveTask;
        if (task == null || !task.active) return;
        try {
            if (client.level != task.level) throw new IllegalStateException("世界已切换");
            if (tickSurvival()) return;
            requireAtomicSafety();
            String unsafe = followSafetyReason();
            if (unsafe != null) throw new IllegalStateException(unsafe);
            if (System.currentTimeMillis() - task.startedAt > 60_000) { finishMove("timeout", "移动超过 60 秒"); return; }
            double x = task.position.getX() + 0.5, y = task.oreCenter ? task.standingY : task.position.getY(), z = task.position.getZ() + 0.5;
            boolean grounded = client.player.onGround();
            if (!task.oreCenter && grounded && FollowPathfinder.withinFollowDistance(client.player.getX(), client.player.getY(), client.player.getZ(), x, y, z, task.distance)) {
                finishMove("completed", "已到达目标附近"); return;
            }
            if (ClientScreen.current(client) instanceof ChatScreen) {
                releaseMoveInput();
                task.state = "paused";
                task.message = "等待关闭聊天框后继续移动";
                task.waypoints.clear();
                task.nextRepathAt = task.noPathSince = 0;
                task.stalledTicks = 0;
                return;
            }
            if ("paused".equals(task.state)) {
                task.state = "pathfinding";
                task.message = "正在寻找安全路线";
            }
            prepareActionInventory(true);
            if (task.blueprintStand) client.player.setSprinting(false);
            if (task.oreCenter && grounded && client.player.blockPosition().getX() == task.position.getX()
                    && client.player.blockPosition().getZ() == task.position.getZ()
                    && Math.abs(client.player.getY() - y) <= 0.05) {
                if (centeredOnPillar(task.position)) {
                    finishMove("completed", task.blueprintStand ? "已到达施工站位" : "已到达下挖站位中心");
                } else if (new FollowTerrain(false).canMove(client.player.getX(), client.player.getY(), client.player.getZ(), x, y, z)) {
                    client.player.setYRot((float) Math.toDegrees(Math.atan2(client.player.getX() - x, z - client.player.getZ())));
                    client.options.keyJump.setDown(false);
                    client.options.keyUp.setDown(true);
                    task.state = "moving";
                } else {
                    finishMove("stuck", task.blueprintStand ? "施工站位无法安全到达" : "下挖站位中心无法安全到达");
                }
                return;
            }
            if (task.state.equals("moving") && client.player.position().distanceToSqr(task.lastPosition) < 0.0025) task.stalledTicks++;
            else task.stalledTicks = 0;
            task.lastPosition = client.player.position();
            if (task.stalledTicks >= 50) { finishMove("stuck", "持续 5 秒无法移动"); return; }
            while (grounded && !task.waypoints.isEmpty()) {
                var point = task.waypoints.peek();
                if (Math.hypot(point.centerX() - client.player.getX(), point.centerZ() - client.player.getZ()) > 0.22 || Math.abs(point.y() - client.player.getY()) > 0.25) break;
                task.waypoints.remove();
            }
            long now = System.currentTimeMillis();
            if (grounded && (task.waypoints.isEmpty() || now >= task.nextRepathAt || task.stalledTicks >= 10) && now >= task.nextRepathAt) {
                var start = new FollowPathfinder.Point(client.player.blockPosition().getX(), client.player.getY(), client.player.blockPosition().getZ());
                var terrain = new FollowTerrain(false);
                var route = task.oreCenter
                    ? FollowPathfinder.find(terrain, start, x, y, z, 0,
                        point -> point.x() == task.position.getX() && point.z() == task.position.getZ() && Math.abs(point.y() - y) <= 0.05)
                    : FollowPathfinder.find(terrain, start, x, y, z, task.distance);
                task.waypoints.clear();
                task.waypoints.addAll(route.steps());
                task.nextRepathAt = now + 750;
            }
            if (task.waypoints.isEmpty()) {
                releaseMoveInput(); task.state = "pathfinding";
                if (task.noPathSince == 0) task.noPathSince = now;
                if (now - task.noPathSince >= 5000) finishMove("stuck", "没有安全可通行路线");
                return;
            }
            var next = task.waypoints.peek();
            if (grounded && !new FollowTerrain(false).canMove(client.player.getX(), client.player.getY(), client.player.getZ(), next.centerX(), next.y(), next.centerZ())) {
                releaseMoveInput(); task.waypoints.clear(); task.nextRepathAt = 0; task.state = "pathfinding";
                if (task.noPathSince == 0) task.noPathSince = now;
                if (now - task.noPathSince >= 5000) finishMove("stuck", "路线持续受阻");
                return;
            }
            task.noPathSince = 0;
            double dx = next.centerX() - client.player.getX(), dz = next.centerZ() - client.player.getZ();
            double horizontal = Math.hypot(dx, dz);
            client.player.setYRot((float) Math.toDegrees(Math.atan2(-dx, dz)));
            client.options.keyJump.setDown(grounded && next.y() - client.player.getY() > 0.6 && horizontal <= 1.35);
            client.options.keyUp.setDown(horizontal > 0.12);
            task.state = "moving";
        } catch (Throwable failure) { finishMove("safety_stop", failure.getMessage()); }
    }

    private void releaseMoveInput() {
        client.options.keyUp.setDown(false);
        client.options.keyJump.setDown(false);
    }

    private void finishMove(String state, String message) {
        if (moveTask == null || !moveTask.active) return;
        moveTask.active = false; moveTask.state = state; moveTask.message = message;
        releaseMoveInput();
        if (moveTicker != null) { moveTicker.cancel(false); moveTicker = null; }
    }

    private JsonObject moveStatusResponse() {
        JsonObject response = baseResponse();
        response.addProperty("status", moveTask == null ? "idle" : moveTask.state);
        if (moveTask != null) response.add("move", moveTask.toJson());
        return response;
    }

    private void handleMiningStart(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        try {
            MiningPlan plan = parseMiningPlan(JsonParser.parseString(readBody(exchange)).getAsJsonObject());
            CompletableFuture<JsonObject> result = new CompletableFuture<>();
            client.execute(() -> {
                try {
                    if (client.player == null || client.level == null || client.gameMode == null) {
                        throw new IllegalStateException("Minecraft 尚未进入可操作的世界");
                    }
                    requireNoAtomicTask();
                    if (miningTask != null && miningTask.isActive()) {
                        throw new IllegalStateException("已有挖矿任务正在运行");
                    }
                    if (followTask != null && followTask.isActive()) {
                        throw new IllegalStateException("正在跟随玩家，请先停止跟随再开始挖矿");
                    }
                    if (client.player.isSpectator() || !client.player.isAlive() || client.player.getHealth() <= 6
                        || client.player.getFoodData().getFoodLevel() <= 6 || client.player.isInLava()) throw new IllegalStateException("玩家状态不适合开始挖矿");
                    prepareActionInventory(false);
                    MiningTask nextTask = new MiningTask(plan);
                    nextTask.inventorySnapshot = inventoryResponse();
                    if (!equipMiningPickaxe(nextTask, null, null)) throw new IllegalStateException("背包中没有可用的镐，无法开始自动挖矿");
                    stopMiningTicker();
                    miningTask = nextTask;
                    miningTask.forwardWasDown = client.options.keyUp.isDown();
                    miningTicker = miningExecutor.scheduleAtFixedRate(() -> client.execute(this::tickMining), 0, 150, TimeUnit.MILLISECONDS);
                    result.complete(miningStatusResponse());
                } catch (Throwable error) {
                    result.completeExceptionally(error);
                }
            });
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "挖矿参数无效" : error.getMessage()));
        }
    }

    private void handleMiningStatus(HttpExchange exchange) throws IOException {
        if (!"GET".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 GET"));
            return;
        }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            try { result.complete(miningStatusResponse()); }
            catch (Throwable error) { result.completeExceptionally(error); }
        });
        try {
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "无法读取挖矿状态" : error.getMessage()));
        }
    }

    private void handleMiningStop(HttpExchange exchange) throws IOException {
        if (!"POST".equalsIgnoreCase(exchange.getRequestMethod())) {
            respond(exchange, 405, error("只支持 POST"));
            return;
        }
        CompletableFuture<JsonObject> result = new CompletableFuture<>();
        client.execute(() -> {
            try {
                if (miningTask != null && miningTask.isActive()) miningTask.finish("stopped", "任务已由用户停止");
                stopMiningTicker();
                result.complete(miningStatusResponse());
            } catch (Throwable error) { result.completeExceptionally(error); }
        });
        try {
            respond(exchange, 200, result.get(5, TimeUnit.SECONDS));
        } catch (java.util.concurrent.TimeoutException error) {
            respond(exchange, 504, error("Minecraft 客户端响应超时"));
        } catch (Exception error) {
            respond(exchange, 400, error(error.getMessage() == null ? "无法停止挖矿" : error.getMessage()));
        }
    }

    private void tickMining() {
        MiningTask task = miningTask;
        if (task == null || !task.isActive()) return;
        if (client.player == null || client.level == null || client.gameMode == null) {
            task.finish("stopped", "Minecraft 已离开世界");
            stopMiningTicker();
            return;
        }
        if (System.currentTimeMillis() - task.startedAt >= task.plan.maxMinutes * 60_000L) {
            task.finish("timeout", "达到最大运行时间");
            stopMiningTicker();
            return;
        }
        if (task.broken >= task.plan.quantity) {
            task.finish("completed", "已达到目标数量");
            stopMiningTicker();
            return;
        }
        if (task.broken >= task.plan.maxBlocks) {
            task.finish("limit_reached", "达到最大挖掘方块数");
            stopMiningTicker();
            return;
        }
        if (tickSurvival()) return;
        if (client.player.getHealth() <= 6.0F) {
            task.finish("safety_stop", "生命值过低");
            stopMiningTicker();
            return;
        }
        if (client.player.getFoodData().getFoodLevel() <= 6) {
            task.finish("safety_stop", "饥饿值过低");
            stopMiningTicker();
            return;
        }
        if (client.player.isInLava()) {
            task.finish("safety_stop", "玩家进入岩浆");
            stopMiningTicker();
            return;
        }
        if (client.player.isSpectator()) {
            task.finish("safety_stop", "不能处于旁观模式");
            stopMiningTicker();
            return;
        }
        try { prepareActionInventory(false); }
        catch (IllegalStateException failure) {
            task.finish("safety_stop", failure.getMessage()); stopMiningTicker(); return;
        }
        if (System.currentTimeMillis() < task.toolReadyAt) {
            releaseForwardInput(); task.state = "equipping"; return;
        }
        if (task.plan.returnWhenFull && inventoryFull()) {
            task.finish("inventory_full", "背包已满");
            stopMiningTicker();
            return;
        }
        BlockPos target = findMiningTarget(task);
        try {
            var targetState = target == null ? null : client.level.getBlockState(target);
            if (!equipMiningPickaxe(task, targetState, target)) {
                task.finish("safety_stop", target == null ? "背包中没有可用的镐" : "背包中没有能正确采集目标方块的镐");
                stopMiningTicker(); return;
            }
            if (System.currentTimeMillis() < task.toolReadyAt) {
                releaseForwardInput(); task.state = "equipping"; return;
            }
        } catch (Exception failure) {
            task.finish("safety_stop", failure.getMessage() == null ? "切换镐子失败" : failure.getMessage());
            stopMiningTicker(); return;
        }
        if (target == null) {
            task.state = "waiting_target";
            task.message = "已装备镐子，等待附近的目标方块";
            task.currentTarget = null;
            releaseForwardInput();
            return;
        }
        task.currentTarget = target;
        double distance = Math.sqrt(client.player.distanceToSqr(target.getX() + 0.5, target.getY() + 0.5, target.getZ() + 0.5));
        if (distance > 4.0) {
            try { prepareActionInventory(true); }
            catch (IllegalStateException failure) {
                task.finish("safety_stop", failure.getMessage());
                stopMiningTicker();
                return;
            }
            moveTowardTarget(task, target, distance);
            return;
        }
        releaseForwardInput();
        task.state = "breaking";
        task.message = "使用已选择的镐子挖掘目标方块";
        try {
            var targetState = client.level.getBlockState(target);
            String targetId = targetState.getBlock().builtInRegistryHolder().getRegisteredName();
            if (client.gameMode.destroyBlock(target)) {
                task.broken += 1;
                task.lastTarget = target;
                task.lastTargetId = targetId;
            }
        } catch (Throwable error) {
            task.finish("error", error.getMessage() == null ? "挖掘失败" : error.getMessage());
            stopMiningTicker();
        }
    }

    private void moveTowardTarget(MiningTask task, BlockPos target, double distance) {
        if (task.lastDistance > 0.0 && distance >= task.lastDistance - 0.02) task.stalledTicks += 1;
        else task.stalledTicks = 0;
        task.lastDistance = distance;
        if (task.stalledTicks >= 40) {
            task.finish("stuck", "无法安全靠近目标方块");
            stopMiningTicker();
            return;
        }
        double dx = target.getX() + 0.5 - client.player.getX();
        double dz = target.getZ() + 0.5 - client.player.getZ();
        float yaw = (float) Math.toDegrees(Math.atan2(-dx, dz));
        client.player.setYRot(yaw);
        client.options.keyUp.setDown(true);
        task.state = "moving";
        task.message = "已装备镐子，正在靠近目标方块";
    }

    private void releaseForwardInput() {
        if (miningTask == null) return;
        client.options.keyUp.setDown(miningTask.forwardWasDown);
    }

    private void prepareActionInventory(boolean needsMovement) {
        if (client.isPaused()) throw new IllegalStateException("游戏已暂停，请恢复游戏后继续操作");
        var player = client.player;
        if (!player.containerMenu.getCarried().isEmpty() || !player.inventoryMenu.getCarried().isEmpty()) {
            throw new IllegalStateException("鼠标上仍有物品，请先放回背包");
        }
        var screen = ClientScreen.current(client);
        if (!needsMovement && player.containerMenu == player.inventoryMenu
                && (screen instanceof InventoryScreen || screen instanceof ChatScreen)) {
            return;
        }
        if ((screen instanceof AbstractContainerScreen<?> || screen instanceof PauseScreen) && screen.shouldCloseOnEsc()) {
            screen.onClose();
        }
        var remainingScreen = ClientScreen.current(client);
        if (remainingScreen != null) {
            throw new IllegalStateException("请关闭 " + remainingScreen.getClass().getSimpleName() + " 后继续操作");
        }
        if (player.containerMenu != player.inventoryMenu) {
            throw new IllegalStateException("容器尚未关闭，请退出容器后继续操作");
        }
    }

    private boolean equipMiningPickaxe(MiningTask task, net.minecraft.world.level.block.state.BlockState targetState, BlockPos target) {
        var inventory = client.player.getInventory();
        List<MiningToolSelector.Tool> tools = new ArrayList<>();
        for (int slot = 0; slot < inventory.getContainerSize(); slot++) {
            var stack = inventory.getItem(slot);
            if (stack.isEmpty()) continue;
            String id = stack.getItem().builtInRegistryHolder().getRegisteredName();
            if (!MiningToolSelector.PRIORITY.contains(id)) continue;
            boolean suitable = targetState == null || (stack.canDestroyBlock(targetState, client.level, target, client.player)
                && (!targetState.requiresCorrectToolForDrops() || stack.isCorrectToolForDrops(targetState)));
            tools.add(new MiningToolSelector.Tool(slot, id, stack.isBroken(), suitable));
        }
        var chosen = MiningToolSelector.choose(tools, inventory.getSelectedSlot());
        if (chosen == null) return false;
        int hotbarSlot = chosen.slot();
        boolean swapped = hotbarSlot >= 9;
        if (swapped) {
            if (++task.equipAttempts > 3) throw new IllegalStateException("服务器未确认背包镐子的交换，请检查背包状态后重试");
            hotbarSlot = inventory.getSelectedSlot();
            for (int slot = 0; slot < 9; slot++) {
                if (inventory.getItem(slot).isEmpty()) { hotbarSlot = slot; break; }
            }
            var source = client.player.inventoryMenu.findSlot(inventory, chosen.slot());
            if (source.isEmpty()) throw new IllegalStateException("无法定位背包中的镐子槽位");
            // A normal numbered-key SWAP moves the displaced hotbar item back to the
            // source slot. Do not mutate local inventory stacks or drop any items.
            client.gameMode.handleContainerInput(client.player.inventoryMenu.containerId, source.getAsInt(), hotbarSlot, ContainerInput.SWAP, client.player);
            var equipped = inventory.getItem(hotbarSlot);
            if (equipped.isEmpty() || equipped.isBroken() || !chosen.itemId().equals(equipped.getItem().builtInRegistryHolder().getRegisteredName())) {
                throw new IllegalStateException("镐子交换失败，挖矿未开始");
            }
        } else {
            task.equipAttempts = 0;
        }
        boolean changedSlot = inventory.getSelectedSlot() != hotbarSlot;
        inventory.setSelectedSlot(hotbarSlot);
        if (changedSlot || swapped) client.player.connection.send(new ServerboundSetCarriedItemPacket(hotbarSlot));
        task.selectedTool = inventoryItemJson(hotbarSlot);
        if (swapped || changedSlot || task.toolReadyAt == 0) {
            task.selectedTool.addProperty("sourceSlot", chosen.slot());
            task.toolReadyAt = System.currentTimeMillis() + (swapped ? 350 : 150);
            task.state = "equipping";
            task.message = "已选择 " + inventory.getItem(hotbarSlot).getHoverName().getString() + "，正在切换镐子";
        }
        return true;
    }

    private BlockPos findMiningTarget(MiningTask task) {
        BlockPos center = client.player.blockPosition();
        BlockPos best = null;
        double bestDistance = Double.MAX_VALUE;
        for (int y = -5; y <= 5; y++) {
            for (int x = -5; x <= 5; x++) {
                for (int z = -5; z <= 5; z++) {
                    BlockPos candidate = center.offset(x, y, z);
                    if (!client.level.isLoaded(candidate)) continue;
                    var state = client.level.getBlockState(candidate);
                    if (state.isAir()) continue;
                    String id = state.getBlock().builtInRegistryHolder().getRegisteredName();
                    if (!isTargetBlock(task.plan.targetBlocks, id)) continue;
                    double distance = client.player.distanceToSqr(candidate.getX() + 0.5, candidate.getY() + 0.5, candidate.getZ() + 0.5);
                    if (distance > 25.0 || distance >= bestDistance) continue;
                    if (!task.plan.allowThroughWallMining && visibleHit(candidate) == null) continue;
                    best = candidate;
                    bestDistance = distance;
                }
            }
        }
        return best;
    }

    private boolean isTargetBlock(Set<String> targets, String blockId) {
        if (targets.contains(blockId)) return true;
        if (blockId.startsWith("minecraft:deepslate_")) {
            String baseId = "minecraft:" + blockId.substring("minecraft:deepslate_".length());
            return targets.contains(baseId);
        }
        return false;
    }

    private boolean inventoryFull() {
        var inventory = client.player.getInventory();
        for (int slot = 0; slot < inventory.getContainerSize(); slot++) {
            if (inventory.getItem(slot).isEmpty()) return false;
        }
        return true;
    }

    private void stopMiningTicker() {
        if (miningTicker != null) {
            releaseForwardInput();
            miningTicker.cancel(false);
            miningTicker = null;
        }
    }

    private JsonObject miningStatusResponse() {
        JsonObject response = baseResponse();
        if (miningTask == null) {
            response.addProperty("status", "idle");
            return response;
        }
        response.add("mining", miningTask.toJson());
        response.addProperty("status", miningTask.state);
        return response;
    }

    private MiningPlan parseMiningPlan(JsonObject body) {
        if (body == null) throw new IllegalArgumentException("挖矿参数不能为空");
        String strategy = body.has("strategy") ? body.get("strategy").getAsString().trim().toLowerCase(Locale.ROOT) : "ore";
        if (!strategy.equals("ore") && !strategy.equals("nearby")) throw new IllegalArgumentException("第一阶段只支持 ore 或 nearby 模式");
        Set<String> targets = new HashSet<>();
        if (body.has("targetBlocks") && body.get("targetBlocks").isJsonArray()) {
            for (var item : body.getAsJsonArray("targetBlocks")) {
                String id = item.getAsString().trim().toLowerCase(Locale.ROOT);
                if (!id.matches("minecraft:[a-z0-9_./-]+")) throw new IllegalArgumentException("目标方块 ID 无效");
                targets.add(id);
            }
        }
        if (targets.isEmpty()) {
            targets.add("minecraft:coal_ore");
            targets.add("minecraft:iron_ore");
            targets.add("minecraft:copper_ore");
            targets.add("minecraft:gold_ore");
            targets.add("minecraft:diamond_ore");
            targets.add("minecraft:redstone_ore");
            targets.add("minecraft:lapis_ore");
            targets.add("minecraft:emerald_ore");
        }
        if (targets.size() > 8) throw new IllegalArgumentException("最多只能指定 8 个目标方块");
        int quantity = integerField(body, "quantity", 1, 256, 1);
        double maxMinutes = numberField(body, "maxMinutes", 0.01, 30.0, 10.0);
        int maxBlocks = integerField(body, "maxBlocks", 1, 512, 256);
        boolean returnWhenFull = body.has("returnWhenFull") && body.get("returnWhenFull").getAsBoolean();
        return new MiningPlan(strategy, targets, quantity, maxMinutes, maxBlocks, returnWhenFull, readThroughWallMining(body));
    }

    private int integerField(JsonObject body, String name, int min, int max, int fallback) {
        int value = body.has(name) ? body.get(name).getAsInt() : fallback;
        if (value < min || value > max) throw new IllegalArgumentException(name + " 超出允许范围");
        return value;
    }

    private double numberField(JsonObject body, String name, double min, double max, double fallback) {
        double value = body.has(name) ? body.get(name).getAsDouble() : fallback;
        if (!Double.isFinite(value) || value < min || value > max) throw new IllegalArgumentException(name + " 超出允许范围");
        return value;
    }

    private String readBody(HttpExchange exchange) throws IOException {
        return readBody(exchange, MAX_BODY_BYTES);
    }

    private String readBody(HttpExchange exchange, int maxBytes) throws IOException {
        if (maxBytes < 1 || maxBytes > 16 * 1024 * 1024) throw new IllegalArgumentException("请求大小限制无效");
        try (InputStream input = exchange.getRequestBody()) {
            byte[] buffer = new byte[maxBytes + 1];
            int offset = 0;
            int read;
            while ((read = input.read(buffer, offset, buffer.length - offset)) != -1) {
                offset += read;
                if (offset > maxBytes) throw new IllegalArgumentException("请求体过大");
                if (offset == buffer.length) break;
            }
            return new String(buffer, 0, offset, StandardCharsets.UTF_8);
        }
    }

    private JsonObject baseResponse() {
        JsonObject response = new JsonObject();
        response.addProperty("ok", true);
        response.addProperty("id", instanceId);
        return response;
    }

    private JsonObject error(String message) {
        JsonObject response = new JsonObject();
        response.addProperty("ok", false);
        response.addProperty("error", message);
        return response;
    }

    private void respond(HttpExchange exchange, int status, JsonObject body) throws IOException {
        byte[] bytes = body.toString().getBytes(StandardCharsets.UTF_8);
        Headers headers = exchange.getResponseHeaders();
        headers.set("Content-Type", "application/json; charset=utf-8");
        headers.set("Cache-Control", "no-store");
        exchange.sendResponseHeaders(status, bytes.length);
        try (var output = exchange.getResponseBody()) {
            output.write(bytes);
        }
    }

    private String safeTitle() {
        return "Minecraft " + SharedConstants.getCurrentVersion().name() + " · " + client.getUser().getName() + " · " + instanceId;
    }

    private record FollowPlan(UUID targetUuid, String targetName, double followDistance, double maxMinutes, boolean ignoreSafety) {}

    private static final class AtomicTask {
        final String id = UUID.randomUUID().toString();
        final String kind;
        BlockPos position;
        String before;
        final net.minecraft.client.multiplayer.ClientLevel level;
        final long startedAt = System.currentTimeMillis();
        long actionStartedAt = startedAt;
        PillarAssist pillar;
        boolean active = true;
        boolean sent;
        boolean naturalLeaf;
        boolean treeHarvest;
        boolean safeOreOpening;
        BlockPos stairLanding;
        BlockPos oreDescentTarget;
        int pickupEntity;
        BlockPos pickupLanding;
        boolean pickupDescent;
        BlockPos directLanding;
        BlockPos directTarget;
        boolean directDescent;
        boolean allowThroughWallMining;
        long changedAt;
        long placementReadyAt;
        long placementSentAt;
        long placementConfirmationMs;
        String state = "running";
        String message = "正在执行方块操作";
        String expected;
        String itemId;
        String desiredState;
        String blueprintTaskId;
        int reselectAttempts;
        BlueprintTarget blueprintPlacement;
        boolean blueprintAirPlacement;
        List<Integer> scaffoldTargets;
        JsonObject selectedItem;
        Direction face;

        AtomicTask(String kind, BlockPos position, String before, net.minecraft.client.multiplayer.ClientLevel level) {
            this.kind = kind; this.position = position; this.before = before; this.level = level;
        }

        JsonObject toJson() {
            JsonObject json = new JsonObject();
            json.addProperty("id", id); json.addProperty("kind", kind); json.addProperty("active", active);
            json.addProperty("state", state); json.addProperty("message", message);
            json.addProperty("beforeBlockId", before); json.addProperty("expectedBlockId", expected);
            if (blueprintTaskId != null) json.addProperty("blueprintTaskId", blueprintTaskId);
            if (desiredState != null) json.addProperty("desiredState", desiredState);
            json.addProperty("changed", state.equals("completed") || pillar != null && pillar.targetChanged);
            if (pillar != null) {
                json.addProperty("assisted", true);
                json.addProperty("temporaryBlockId", pillar.material);
                JsonArray remaining = new JsonArray();
                for (var block : pillar.placed) remaining.add(MiningTask.blockPositionJson(block.position()));
                if (pillar.pending != null) remaining.add(MiningTask.blockPositionJson(pillar.pending));
                json.add("remainingPillarBlocks", remaining);
            }
            json.addProperty("verification", "client_snapshot");
            if (selectedItem != null) json.add("selectedTool", selectedItem);
            json.addProperty("startedAt", startedAt); json.add("position", MiningTask.blockPositionJson(position));
            return json;
        }
    }

    private record BlueprintTarget(BlockPos position, String blockId, String itemId, String blockState,
                                   Map<String, String> properties, String half) {}

    private record BlueprintPlacement(BlockHitResult hit, float yaw, float pitch) {}
    private record BlueprintScaffold(BlueprintPlacement placement, PillarAssist scaffold) {}

    private static final class BlueprintTask {
        final String id = UUID.randomUUID().toString();
        final List<BlueprintTarget> targets;
        final Set<BlockPos> targetPositions = new HashSet<>();
        final boolean allowBreaking;
        final boolean allowPartial;
        final net.minecraft.client.multiplayer.ClientLevel level;
        final long startedAt = System.currentTimeMillis();
        final BitSet completedTargets = new BitSet();
        final BitSet stairs = new BitSet();
        final Map<String, Integer> missing = new HashMap<>();
        int cursor;
        int completed;
        int completedAtPassStart;
        int placed;
        int awaitingSupport;
        int awaitingAccess;
        int awaitingState;
        int pendingCorners;
        int repositionedTarget = -1;
        int approachedTarget = -1;
        int scaffoldTargetIndex = -1;
        boolean active = true;
        boolean waitingAtomic;
        boolean remoteAirRejected;
        CompletableFuture<Boolean> airPlacement;
        long airPlacementDeadline;
        String operationId;
        String state = "running";
        String message = "蓝图任务已创建";

        BlueprintTask(List<BlueprintTarget> targets, boolean allowBreaking, boolean allowPartial, net.minecraft.client.multiplayer.ClientLevel level) {
            this.targets = targets;
            this.allowBreaking = allowBreaking;
            this.allowPartial = allowPartial;
            this.level = level;
            for (var target : targets) targetPositions.add(target.position);
        }

        void markComplete(BlockState actual) {
            markComplete(cursor++, actual);
        }

        void markComplete(int index, BlockState actual) {
            if (completedTargets.get(index)) return;
            if (actual.getBlock() instanceof StairBlock && targets.get(index).properties.containsKey("shape")) stairs.set(index);
            completedTargets.set(index);
            completed++;
        }

        List<Integer> targetsWithinReach(Vec3 eye, double reach) {
            List<Integer> nearby = new ArrayList<>();
            double distanceSquared = reach * reach;
            for (int i = completedTargets.nextClearBit(0); i < targets.size(); i = completedTargets.nextClearBit(i + 1)) {
                if (new AABB(targets.get(i).position).distanceToSqr(eye) <= distanceSquared) nearby.add(i);
            }
            return nearby;
        }

        void startNextPass() {
            cursor = 0;
            completedAtPassStart = completedTargets.cardinality();
            missing.clear();
            awaitingSupport = 0;
            awaitingAccess = 0;
            awaitingState = 0;
            repositionedTarget = -1;
            approachedTarget = -1;
        }

        JsonObject toJson() {
            JsonObject json = new JsonObject();
            json.addProperty("id", id); json.addProperty("active", active); json.addProperty("state", state);
            json.addProperty("message", message); json.addProperty("total", targets.size());
            json.addProperty("completed", completed); json.addProperty("remaining", Math.max(0, targets.size() - completed));
            json.addProperty("placed", placed);
            json.addProperty("remoteAirRejected", remoteAirRejected);
            if (state.equals("partial")) {
                JsonObject missingMaterials = new JsonObject();
                missing.forEach(missingMaterials::addProperty);
                json.add("missing", missingMaterials);
                json.addProperty("awaitingSupport", awaitingSupport);
                json.addProperty("awaitingAccess", awaitingAccess);
                json.addProperty("awaitingState", awaitingState + pendingCorners);
            }
            json.addProperty("cursor", cursor); json.addProperty("allowBreaking", allowBreaking); json.addProperty("startedAt", startedAt);
            int currentIndex = scaffoldTargetIndex >= 0 ? scaffoldTargetIndex : cursor;
            if (currentIndex < targets.size()) {
                BlueprintTarget target = targets.get(currentIndex);
                json.add("current", MiningTask.blockPositionJson(target.position));
                json.addProperty("currentBlockId", target.blockId); json.addProperty("currentBlockState", target.blockState);
            }
            if (operationId != null) json.addProperty("operationId", operationId);
            return json;
        }
    }

    private static final class MoveTask {
        final String id = UUID.randomUUID().toString();
        final BlockPos position;
        final double distance;
        final net.minecraft.client.multiplayer.ClientLevel level;
        final long startedAt = System.currentTimeMillis();
        final ArrayDeque<FollowPathfinder.Point> waypoints = new ArrayDeque<>();
        Vec3 lastPosition;
        boolean active = true;
        String state = "pathfinding";
        String message = "正在寻找安全路线";
        long nextRepathAt;
        long noPathSince;
        int stalledTicks;
        boolean oreCenter;
        boolean blueprintStand;
        String blueprintTaskId;
        double standingY;

        MoveTask(BlockPos position, double distance, net.minecraft.client.multiplayer.ClientLevel level, Vec3 lastPosition) {
            this.position = position; this.distance = distance; this.level = level; this.lastPosition = lastPosition;
        }

        JsonObject toJson() {
            JsonObject json = new JsonObject();
            json.addProperty("id", id); json.addProperty("state", state); json.addProperty("active", active);
            json.addProperty("message", message); json.addProperty("distance", distance);
            json.addProperty("startedAt", startedAt); json.add("position", MiningTask.blockPositionJson(position));
            if (blueprintTaskId != null) json.addProperty("blueprintTaskId", blueprintTaskId);
            json.addProperty("remainingWaypoints", waypoints.size());
            return json;
        }
    }

    private static final class FollowTask {
        private final FollowPlan plan;
        private final UUID targetUuid;
        private final String targetName;
        private BlockPos destination;
        private final net.minecraft.client.multiplayer.ClientLevel level;
        private final long startedAt = System.currentTimeMillis();
        private String state = "following";
        private String message = "跟随任务已创建";
        private double distance;
        private net.minecraft.world.phys.Vec3 lastPosition;
        private int stalledTicks;
        private boolean ownsInput = true;
        private boolean ignoreSafety;
        private final ArrayDeque<FollowPathfinder.Point> waypoints = new ArrayDeque<>();
        private long nextRepathAt;
        private long noPathSince;
        private String navigation = "searching";

        private FollowTask(FollowPlan plan, Player target, net.minecraft.client.multiplayer.ClientLevel level, net.minecraft.world.phys.Vec3 position) {
            this.plan = plan;
            this.targetUuid = target.getUUID();
            this.targetName = target.getGameProfile().name();
            this.level = level;
            this.lastPosition = position;
            this.ignoreSafety = plan.ignoreSafety();
        }

        private boolean isActive() { return Set.of("following", "holding", "paused", "pathfinding").contains(state); }
        private void finish(String state, String message) { this.state = state; this.message = message; }

        private JsonObject toJson() {
            JsonObject json = new JsonObject();
            json.addProperty("state", state);
            json.addProperty("active", isActive());
            json.addProperty("message", message);
            json.addProperty("targetUuid", targetUuid.toString());
            json.addProperty("targetName", targetName);
            json.addProperty("distance", distance);
            json.addProperty("navigation", navigation);
            json.addProperty("ignoreSafety", ignoreSafety);
            json.addProperty("remainingWaypoints", waypoints.size());
            json.addProperty("followDistance", plan.followDistance);
            json.addProperty("maxMinutes", plan.maxMinutes);
            json.addProperty("startedAt", startedAt);
            json.addProperty("elapsedMs", Math.max(0, System.currentTimeMillis() - startedAt));
            return json;
        }
    }

    private record MiningPlan(String strategy, Set<String> targetBlocks, int quantity, double maxMinutes, int maxBlocks, boolean returnWhenFull, boolean allowThroughWallMining) {}

    private static final class MiningTask {
        private final MiningPlan plan;
        private final long startedAt = System.currentTimeMillis();
        private int broken;
        private String state = "running";
        private String message = "任务已启动";
        private BlockPos currentTarget;
        private BlockPos lastTarget;
        private String lastTargetId;
        private boolean forwardWasDown;
        private double lastDistance;
        private int stalledTicks;
        private JsonObject inventorySnapshot;
        private JsonObject selectedTool;
        private long toolReadyAt;
        private int equipAttempts;

        private MiningTask(MiningPlan plan) { this.plan = plan; }

        private boolean isActive() {
            return Set.of("running", "equipping", "moving", "breaking", "waiting_target").contains(state);
        }

        private void finish(String state, String message) {
            this.state = state;
            this.message = message;
            this.currentTarget = null;
        }

        private JsonObject toJson() {
            JsonObject json = new JsonObject();
            json.addProperty("state", state);
            json.addProperty("message", message);
            json.addProperty("toolSelectionPolicy", "pickaxe_priority_v1");
            if (inventorySnapshot != null) json.add("inventoryBeforeStart", inventorySnapshot);
            if (selectedTool != null) json.add("selectedTool", selectedTool);
            json.addProperty("strategy", plan.strategy());
            json.addProperty("quantity", plan.quantity());
            json.addProperty("broken", broken);
            json.addProperty("maxBlocks", plan.maxBlocks());
            json.addProperty("maxMinutes", plan.maxMinutes());
            json.addProperty("startedAt", startedAt);
            json.addProperty("elapsedMs", Math.max(0L, System.currentTimeMillis() - startedAt));
            JsonArray targets = new JsonArray();
            plan.targetBlocks().forEach(targets::add);
            json.add("targetBlocks", targets);
            if (currentTarget != null) json.add("currentTarget", blockPositionJson(currentTarget));
            if (lastTarget != null) {
                json.add("lastTarget", blockPositionJson(lastTarget));
                if (lastTargetId != null) json.addProperty("lastTargetId", lastTargetId);
            }
            return json;
        }

        private static JsonObject blockPositionJson(BlockPos pos) {
            JsonObject json = new JsonObject();
            json.addProperty("x", pos.getX());
            json.addProperty("y", pos.getY());
            json.addProperty("z", pos.getZ());
            return json;
        }
    }

    private String randomToken() {
        byte[] bytes = new byte[24];
        new SecureRandom().nextBytes(bytes);
        return HexFormat.of().formatHex(bytes);
    }
}
