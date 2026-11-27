package com.controlme.mod;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonObject;
import com.mojang.blaze3d.platform.InputConstants;
import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.components.Button;
import net.minecraft.client.gui.screens.ChatScreen;
import net.minecraft.client.gui.screens.DeathScreen;
import net.minecraft.client.input.KeyEvent;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.component.DataComponents;
import net.minecraft.network.chat.contents.TranslatableContents;
import net.minecraft.network.protocol.game.ServerboundMovePlayerPacket;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.tags.ItemTags;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.EquipmentSlotGroup;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.entity.OwnableEntity;
import net.minecraft.world.entity.ai.attributes.Attributes;
import net.minecraft.world.entity.monster.Creeper;
import net.minecraft.world.entity.monster.Enemy;
import net.minecraft.world.entity.player.Player;
import net.minecraft.world.entity.projectile.ProjectileUtil;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;
import net.minecraft.world.item.CrossbowItem;
import net.minecraft.world.item.enchantment.Enchantments;
import net.minecraft.world.item.enchantment.ItemEnchantments;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import java.util.ArrayDeque;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.HashSet;
import java.util.List;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.ScheduledFuture;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;
import java.util.function.BiPredicate;
import java.util.function.BooleanSupplier;
import java.util.function.Supplier;
import java.util.regex.Pattern;

/** Bounded combat against verified hostile entities, on the client thread. */
final class CombatController {
    private static final int MAX_RADIUS = 16;
    private static final int MAX_TARGETS = 24;
    private static final long STALL_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final long DUEL_ROUTE_STALL_NANOS = TimeUnit.SECONDS.toNanos(20);
    private static final long REPATH_NANOS = TimeUnit.MILLISECONDS.toNanos(750);
    private static final double REACH_MARGIN = 0.15;
    private static final double RANGED_DISTANCE = 5;
    private static final double CREEPER_APPROACH_RADIUS = 5;
    private static final double CREEPER_BLAST_RADIUS = 6;
    private static final double CHARGED_CREEPER_BLAST_RADIUS = 12;
    private static final double SPRINT_BRAKE_DISTANCE = 4;
    private static final long DEFENSE_LEASE_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final long CANCEL_GRACE_NANOS = TimeUnit.SECONDS.toNanos(5);
    private static final long DUEL_NO_DAMAGE_NANOS = TimeUnit.SECONDS.toNanos(25);
    private static final long DUEL_INVITATION_NANOS = TimeUnit.SECONDS.toNanos(90);
    private static final Pattern UUID_PATTERN = Pattern.compile("[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}");

    private final Minecraft client;
    private final ScheduledExecutorService executor;
    private final Supplier<FollowPathfinder.Terrain> terrain;
    private final BiPredicate<Vec3, FollowPathfinder.Point> canStep;
    private final Supplier<Boolean> idle;
    private final BooleanSupplier survival;
    private final Runnable cancelSurvival;
    private Task task;
    private volatile ScheduledFuture<?> ticker;
    private LocalPlayer defensePlayer;
    private String duelTrigger;
    private final ArrayDeque<DuelInvitation> duelInvitations = new ArrayDeque<>();
    private final ArrayDeque<OutgoingChat> outgoingChat = new ArrayDeque<>();
    private JsonObject duelResult;
    private long lastDefenseLease;
    private long defenseCancelledAt;
    private boolean defenseCancelled;

    private enum Trigger { REQUESTED, RETALIATION, CREEPER_THREAT, DUEL }
    private enum Mode { AUTO, MELEE, BOW, CROSSBOW }
    private enum Use { NONE, SHIELD, BOW, CROSSBOW }

    CombatController(Minecraft client, ScheduledExecutorService executor, Supplier<FollowPathfinder.Terrain> terrain,
            BiPredicate<Vec3, FollowPathfinder.Point> canStep, Supplier<Boolean> idle,
            BooleanSupplier survival, Runnable cancelSurvival) {
        this.client = client;
        this.executor = executor;
        this.terrain = terrain;
        this.canStep = canStep;
        this.idle = idle;
        this.survival = survival;
        this.cancelSurvival = cancelSurvival;
    }

    boolean isActive() {
        return task != null && task.active;
    }

    boolean requestsSprint() {
        return isActive() && task.sprintRequested && task.player == client.player && task.level == client.level;
    }

    void respawnAfterDuel() {
        if (task == null || !task.duel || task.active || !task.state.equals("defeated")
                || task.respawnRequested || task.player != client.player || task.level != client.level
                || !task.player.isDeadOrDying() || !(ClientScreen.current(client) instanceof DeathScreen screen)) return;
        for (var child : screen.children()) {
            if (child instanceof Button button && button.active && button.visible
                    && button.getMessage().getContents() instanceof TranslatableContents text
                    && text.getKey().equals("deathScreen.respawn")) {
                task.respawnRequested = true;
                button.onPress(new KeyEvent(InputConstants.KEY_RETURN, 0, 0));
                return;
            }
        }
    }

    JsonObject targets(JsonObject body) {
        if (!Set.of("radius").containsAll(body.keySet())) throw new IllegalArgumentException("扫描战斗目标只支持 radius");
        int radius = body.has("radius") ? integer(body, "radius", 1, MAX_RADIUS) : MAX_RADIUS;
        LocalPlayer player = client.player;
        ClientLevel level = client.level;
        if (player == null || level == null) throw new IllegalStateException("请先进入 Minecraft 世界");
        String dimension = dimension(level);
        JsonArray targets = new JsonArray();
        level.getEntities(player, player.getBoundingBox().inflate(radius), entity ->
                eligible(player, entity) && entity.distanceToSqr(player) <= radius * radius)
            .stream().sorted(Comparator.comparingDouble(entity -> entity.distanceToSqr(player)))
            .forEach(entity -> targets.add(targetJson((LivingEntity) entity, dimension, player)));
        JsonObject result = new JsonObject();
        result.addProperty("ok", true);
        result.addProperty("dimension", dimension);
        result.add("targets", targets);
        return result;
    }

    JsonObject start(JsonObject body) {
        if (!Set.of("taskId", "entityId", "entityUuid", "targets", "dimension", "mode").containsAll(body.keySet())) {
            throw new IllegalArgumentException("战斗参数无效");
        }
        UUID taskId = uuid(body, "taskId");
        LocalPlayer player = client.player;
        ClientLevel level = client.level;
        checkPlayer();
        if (!dimension(level).equals(string(body, "dimension"))) throw new IllegalArgumentException("维度不匹配，请重新扫描目标");
        List<LivingEntity> targets = new ArrayList<>();
        if (body.has("targets")) {
            JsonElement requested = body.get("targets");
            if (body.has("entityId") || body.has("entityUuid") || !requested.isJsonArray()
                    || requested.getAsJsonArray().isEmpty() || requested.getAsJsonArray().size() > MAX_TARGETS) {
                throw new IllegalArgumentException("targets 必须包含 1 至 24 个目标，且单次只能使用一种目标格式");
            }
            Set<UUID> seen = new HashSet<>();
            for (JsonElement entry : requested.getAsJsonArray()) {
                if (!entry.isJsonObject() || !entry.getAsJsonObject().keySet().equals(Set.of("entityId", "entityUuid"))) {
                    throw new IllegalArgumentException("每个目标必须提供 entityId 和 entityUuid");
                }
                LivingEntity target = resolveTarget(player, level, entry.getAsJsonObject());
                if (!seen.add(target.getUUID())) throw new IllegalArgumentException("战斗列表中存在重复目标");
                targets.add(target);
            }
        } else {
            targets.add(resolveTarget(player, level, body));
        }
        Mode mode = body.has("mode") ? Mode.valueOf(string(body, "mode").toUpperCase(Locale.ROOT)) : Mode.AUTO;
        begin(taskId, player, level, targets, mode, Trigger.REQUESTED, null);
        return status();
    }

    private static LivingEntity resolveTarget(LocalPlayer player, ClientLevel level, JsonObject descriptor) {
        Entity entity = level.getEntity(integer(descriptor, "entityId", 1, Integer.MAX_VALUE));
        UUID entityUuid = uuid(descriptor, "entityUuid");
        if (!eligible(player, entity) || !entityUuid.equals(entity.getUUID()) || entity.distanceToSqr(player) > MAX_RADIUS * MAX_RADIUS) {
            throw new IllegalStateException("目标不在当前范围内或不可攻击");
        }
        return (LivingEntity) entity;
    }

    JsonObject armDefense(JsonObject body) {
        if (!Set.of("accountId", "duelTrigger").containsAll(body.keySet())) throw new IllegalArgumentException("绑定参数无效");
        if (client.player == null || !client.getUser().getProfileId().equals(uuid(body, "accountId"))) {
            throw new IllegalStateException("反击绑定的玩家已变化");
        }
        String trigger = body.has("duelTrigger") ? string(body, "duelTrigger").strip() : null;
        if (trigger != null && (trigger.isBlank() || trigger.length() > 80 || trigger.codePoints().anyMatch(Character::isISOControl))) {
            throw new IllegalArgumentException("决斗触发名无效");
        }
        if (defensePlayer != client.player || !java.util.Objects.equals(duelTrigger, trigger)) duelInvitations.clear();
        defensePlayer = client.player;
        duelTrigger = trigger;
        lastDefenseLease = System.nanoTime();
        return status();
    }

    void onDuelChat(UUID sender, String name, String message, boolean privateMessage) {
        LocalPlayer player = client.player;
        if (player == null || client.level == null || duelTrigger == null || !defenseArmed(player)) return;
        boolean ownMessage = sender.equals(player.getUUID());
        String account = player.getGameProfile().name();
        if (DuelChat.isStop(message, duelTrigger, account)) {
            duelInvitations.removeIf(invitation -> ownMessage || invitation.sender.equals(sender));
            if (isActive() && task.duel && (ownMessage || sender.equals(task.target.getUUID()))) {
                cancelCombat(task, "已收到停止指令，决斗取消");
            }
            return;
        }
        if (ownMessage || !privateMessage && !DuelChat.addressedToBot(message, duelTrigger, account)) return;
        if (duelInvitations.size() == 64) duelInvitations.removeFirst();
        duelInvitations.addLast(new DuelInvitation(UUID.randomUUID(), sender, name, message, client.level, System.nanoTime()));
    }

    JsonObject claimDuelChat(JsonObject body) {
        if (!body.keySet().equals(Set.of("sender", "message"))) throw new IllegalArgumentException("须提供聊天发送者和原始消息");
        String sender = string(body, "sender");
        String message = string(body, "message");
        JsonObject result = new JsonObject();
        result.addProperty("ok", true);
        pruneDuelInvitations();
        for (DuelInvitation invitation : duelInvitations) {
            if (invitation.claimed || !invitation.name.equalsIgnoreCase(sender) || !invitation.message.equals(message)) continue;
            invitation.claimed = true;
            result.addProperty("invitationId", invitation.id.toString());
            break;
        }
        return result;
    }

    void recordOutgoingChat(String message) {
        var server = client.getCurrentServer();
        LocalPlayer player = client.player;
        if (server == null || player == null || client.level == null || !message.contains("@")) return;
        if (outgoingChat.size() == 32) outgoingChat.removeFirst();
        outgoingChat.addLast(new OutgoingChat(player, client.level, server.ip, message, System.nanoTime()));
    }

    JsonObject takeOutgoingChat(JsonObject body) {
        if (!body.keySet().equals(Set.of("message"))) throw new IllegalArgumentException("须提供聊天正文");
        String message = string(body, "message");
        long now = System.nanoTime();
        outgoingChat.removeIf(entry -> entry.player != client.player || entry.level != client.level
            || now - entry.sentAt >= TimeUnit.SECONDS.toNanos(15));
        JsonObject result = new JsonObject();
        result.addProperty("ok", true);
        var server = client.getCurrentServer();
        var match = outgoingChat.stream().filter(entry -> server != null && entry.server.equalsIgnoreCase(server.ip)
            && entry.message.equals(message)).findFirst();
        if (match.isPresent()) {
            OutgoingChat entry = match.get();
            outgoingChat.remove(entry);
            result.addProperty("sender", entry.player.getGameProfile().name());
            result.addProperty("senderUuid", entry.player.getUUID().toString());
            result.addProperty("server", entry.server);
            result.addProperty("dimension", dimension(entry.level));
        }
        return result;
    }

    JsonObject claimLocalDuelChat(JsonObject body) {
        if (!body.keySet().equals(Set.of("senderUuid", "server", "dimension", "message"))) {
            throw new IllegalArgumentException("本机决斗聊天参数无效");
        }
        LocalPlayer player = client.player;
        var server = client.getCurrentServer();
        String message = string(body, "message");
        UUID sender = uuid(body, "senderUuid");
        if (duelTrigger == null || !defenseArmed(player) || client.level == null || client.getSingleplayerServer() != null
                || server == null || !server.ip.equalsIgnoreCase(string(body, "server"))
                || !dimension(client.level).equals(string(body, "dimension"))
                || sender.equals(player.getUUID())
                || !DuelChat.addressedToBot(message, duelTrigger, player.getGameProfile().name())) {
            throw new IllegalStateException("邀战窗口、服务器或维度已切换");
        }
        Player challenger = client.level.getPlayerByUUID(sender);
        if (!duelOpponent(player, challenger) || challenger.distanceToSqr(player) > MAX_RADIUS * MAX_RADIUS) {
            throw new IllegalStateException("邀请者须在 16 格内且当前可参加决斗");
        }
        JsonObject result = new JsonObject();
        result.addProperty("ok", true);
        if (DuelChat.isStop(message, duelTrigger, player.getGameProfile().name())) {
            duelInvitations.removeIf(invitation -> invitation.sender.equals(sender));
            if (isActive() && task.duel && task.target.getUUID().equals(sender)) cancelCombat(task, "已收到停止指令，决斗取消");
            result.addProperty("stopped", true);
            return result;
        }
        pruneDuelInvitations();
        if (duelInvitations.size() == 64) duelInvitations.removeFirst();
        var invitation = new DuelInvitation(UUID.randomUUID(), sender, challenger.getGameProfile().name(), message,
            client.level, System.nanoTime());
        invitation.claimed = true;
        duelInvitations.addLast(invitation);
        result.addProperty("invitationId", invitation.id.toString());
        return result;
    }

    JsonObject startDuel(JsonObject body) {
        if (!Set.of("invitationId", "opening", "mode").containsAll(body.keySet())) throw new IllegalArgumentException("决斗参数无效");
        UUID id = uuid(body, "invitationId");
        String opening = string(body, "opening").strip();
        if (opening.isEmpty() || opening.length() > 256 || opening.startsWith("/")
                || opening.codePoints().anyMatch(Character::isISOControl)) {
            throw new IllegalArgumentException("决斗开场消息无效");
        }
        pruneDuelInvitations();
        var invitation = duelInvitations.stream().filter(entry -> entry.claimed && entry.id.equals(id)).findFirst()
            .orElseThrow(() -> new IllegalStateException("决斗邀请已失效或取消"));
        LocalPlayer player = client.player;
        if (duelTrigger == null || !defenseArmed(player)) throw new IllegalStateException("决斗窗口绑定已失效");
        if (isActive() || !idle.get()) throw new IllegalStateException("机器人当前正在执行任务");
        Player challenger = client.level.getPlayerByUUID(invitation.sender);
        if (!duelOpponent(player, challenger) || challenger.distanceToSqr(player) > MAX_RADIUS * MAX_RADIUS) {
            throw new IllegalStateException("邀请者须在 16 格内且当前可参加决斗");
        }
        Mode mode = body.has("mode") ? Mode.valueOf(string(body, "mode").toUpperCase(Locale.ROOT)) : Mode.AUTO;
        begin(id, player, client.level, List.of(challenger), mode, Trigger.DUEL, opening);
        duelInvitations.remove(invitation);
        JsonObject response = status();
        response.addProperty("sent", opening);
        return response;
    }

    private void pruneDuelInvitations() {
        long now = System.nanoTime();
        duelInvitations.removeIf(entry -> entry.level != client.level || now - entry.createdAt >= DUEL_INVITATION_NANOS);
    }

    void onDamage(LocalPlayer player, Entity attacker) {
        if (player != client.player || !defenseArmed(player)
                || !eligible(player, attacker) || attacker.distanceToSqr(player) > MAX_RADIUS * MAX_RADIUS) return;
        if (isActive()) addDefenseTarget(player, (LivingEntity) attacker);
        else startDefense(player, (LivingEntity) attacker, Trigger.RETALIATION);
    }

    void checkCreeperThreats() {
        LocalPlayer player = client.player;
        ClientLevel level = client.level;
        if (level == null || !defenseArmed(player) || !player.isAlive() || player.isCreative() || player.isSpectator()
                || client.isPaused() || ClientScreen.current(client) != null
                || (isActive() ? !task.defensive || task.player != player || task.level != level : !canStartDefense(player))) {
            return;
        }
        level.getEntitiesOfClass(Creeper.class, player.getBoundingBox().inflate(CHARGED_CREEPER_BLAST_RADIUS)).stream()
            .filter(creeper -> eligible(player, creeper) && creeperThreat(player, creeper)
                && (!isActive() || !hasDefenseTarget(creeper))
                && clearLine(level, player, player.getEyePosition(), creeper.getBoundingBox().getCenter()))
            .min(threatPriority(player)).ifPresent(creeper -> {
                if (isActive()) addDefenseTarget(player, creeper);
                else startDefense(player, creeper, Trigger.CREEPER_THREAT);
            });
    }

    private static boolean creeperThreat(LocalPlayer player, Creeper creeper) {
        double radius = isFusing(creeper) ? (creeper.isPowered() ? CHARGED_CREEPER_BLAST_RADIUS : CREEPER_BLAST_RADIUS)
            : CREEPER_APPROACH_RADIUS;
        return creeper.distanceToSqr(player) <= radius * radius;
    }

    private static boolean isFusing(Entity entity) {
        return entity instanceof Creeper creeper && (creeper.isIgnited() || creeper.getSwellDir() > 0);
    }

    private static Comparator<Entity> threatPriority(LocalPlayer player) {
        return Comparator.comparing((Entity entity) -> !isFusing(entity))
            .thenComparingDouble(entity -> entity.distanceToSqr(player));
    }

    private void addDefenseTarget(LocalPlayer player, LivingEntity attacker) {
        if (task.defensive && task.player == player && task.level == client.level && task.targets.size() < MAX_TARGETS
                && !hasDefenseTarget(attacker)) {
            task.targets.add(new FightTarget(attacker, task.level, player));
        }
    }

    private boolean hasDefenseTarget(Entity entity) {
        return task.targets.stream().anyMatch(target -> target.entity.getUUID().equals(entity.getUUID()));
    }

    private boolean canStartDefense(LocalPlayer player) {
        return idle.get() && ClientScreen.current(client) == null && !player.isUsingItem()
            && !client.options.keyAttack.isDown() && !client.options.keyUse.isDown()
            && (!defenseCancelled || System.nanoTime() - defenseCancelledAt >= CANCEL_GRACE_NANOS);
    }

    private void startDefense(LocalPlayer player, LivingEntity attacker, Trigger trigger) {
        if (!canStartDefense(player)) return;
        try {
            begin(UUID.randomUUID(), player, client.level, List.of(attacker), Mode.AUTO, trigger, null);
        } catch (IllegalStateException ignored) {
            // Player or equipment cannot safely enter combat.
        }
    }

    boolean defenseArmed(LocalPlayer player) {
        return player != null && defensePlayer == player && System.nanoTime() - lastDefenseLease < DEFENSE_LEASE_NANOS;
    }

    boolean ownsItemUse() {
        return isActive() && task.player == client.player && task.level == client.level
            && task.use != Use.NONE && usingExpectedItem(task);
    }

    boolean hasNearbyThreat() {
        return isActive() && task.player == client.player && task.level == client.level
            && task.targets.stream().anyMatch(target -> eligible(task.player, target.entity)
                && target.entity.distanceToSqr(task.player) < RANGED_DISTANCE * RANGED_DISTANCE);
    }

    boolean pauseForFood() {
        if (!isActive()) return true;
        Task fighting = task;
        if (fighting.player != client.player || fighting.level != client.level
                || fighting.player.getInventory().getSelectedSlot() != fighting.selectedSlot) return false;
        stopUse(fighting, false);
        holdPosition(fighting);
        return true;
    }

    private void begin(UUID taskId, LocalPlayer player, ClientLevel level, List<LivingEntity> targets, Mode mode,
                       Trigger trigger, String opening) {
        checkPlayer();
        if (player.isUsingItem()) throw new IllegalStateException("玩家正在使用物品");
        int melee = mode == Mode.AUTO || mode == Mode.MELEE ? meleeSlot(player, trigger == Trigger.DUEL) : -1;
        int ranged = mode != Mode.MELEE ? rangedSlot(player, mode) : -1;
        if (melee < 0 && ranged < 0) throw new IllegalStateException("快捷栏没有可用武器或远程弹药");
        Task started = new Task(taskId, player, level, targets, mode, trigger);
        if (opening != null) player.connection.sendChat(opening);
        AtomicBoolean pending = new AtomicBoolean();
        ticker = executor.scheduleAtFixedRate(() -> {
            if (!pending.compareAndSet(false, true)) return;
            client.execute(() -> {
                try { if (task == started && started.active) tick(started); }
                finally { pending.set(false); }
            });
        }, 50, 50, TimeUnit.MILLISECONDS);
        task = started;
    }

    JsonObject stop(JsonObject body) {
        if (!body.keySet().equals(Set.of("taskId"))) throw new IllegalArgumentException("必须提供战斗 taskId");
        UUID id = uuid(body, "taskId");
        if (isActive() && task.id.equals(id)) {
            cancelCombat(task, "已取消战斗");
        }
        return status();
    }

    private void cancelCombat(Task fighting, String message) {
        defenseCancelledAt = System.nanoTime();
        defenseCancelled = true;
        finish(fighting, "cancelled", message);
    }

    JsonObject status() {
        JsonObject response = new JsonObject();
        response.addProperty("ok", true);
        response.addProperty("status", task == null ? "idle" : task.state);
        response.addProperty("defenseArmed", defenseArmed(client.player));
        if (duelResult != null) response.add("duelResult", duelResult);
        if (task != null) {
            JsonObject combat = new JsonObject();
            combat.addProperty("id", task.id.toString());
            combat.addProperty("active", task.active);
            combat.addProperty("state", task.state);
            combat.addProperty("message", task.message);
            combat.addProperty("strikes", task.strikes);
            combat.addProperty("shots", task.shots);
            combat.addProperty("blocksRaised", task.blocksRaised);
            combat.addProperty("trigger", task.trigger.name().toLowerCase(Locale.ROOT));
            combat.addProperty("weapon", task.weapon);
            combat.add("target", task.targetSnapshot);
            JsonArray targets = new JsonArray();
            for (FightTarget target : task.targets) {
                JsonObject snapshot = target.snapshot.deepCopy();
                snapshot.addProperty("state", target.state);
                targets.add(snapshot);
            }
            combat.add("targets", targets);
            combat.addProperty("defeatedCount", task.defeatedCount());
            response.add("combat", combat);
        }
        return response;
    }

    void shutdown() {
        ScheduledFuture<?> scheduled = ticker;
        if (scheduled != null) scheduled.cancel(false);
    }

    private void tick(Task fighting) {
        try {
            LocalPlayer player = fighting.player;
            long now = System.nanoTime();
            if (fighting.duel && player.isDeadOrDying()) {
                fighting.outcome = fighting.target.isDeadOrDying() ? "draw" : "loss";
                finish(fighting, "defeated", "机器人生命值归零");
                return;
            }
            if (client.level != fighting.level || client.player != player) {
                finish(fighting, "safety_stop", "玩家或世界已切换");
                return;
            }
            List<LivingEntity> remaining = observeTargets(fighting);
            if (remaining.isEmpty()) {
                finishGroup(fighting);
                return;
            }
            if ((fighting.defensive || fighting.duel) && (!defenseArmed(player) || fighting.duel && duelTrigger == null)) {
                finish(fighting, "cancelled", "自动战斗的窗口绑定已失效");
                return;
            }
            if (!fighting.duel && now - fighting.startedAt >= TimeUnit.SECONDS.toNanos(fighting.timeoutSeconds)) {
                finish(fighting, "timeout", "战斗超过 " + fighting.timeoutSeconds + " 秒，已确认击败 "
                    + fighting.defeatedCount() + "/" + fighting.targets.size() + " 只目标");
                return;
            }
            if (survival.getAsBoolean()) {
                fighting.lastDuelProgressAt = now;
                fighting.update("paused", "优先恢复生存状态，随后继续战斗");
                return;
            }
            checkPlayer();
            if (!fighting.duel && (player.getHealth() <= 6 || player.getFoodData().getFoodLevel() <= 6)) {
                throw new IllegalStateException("玩家生命值或饥饿值过低");
            }
            if (ClientScreen.current(client) instanceof ChatScreen) {
                stopUse(fighting, false);
                releaseMovement(fighting);
                fighting.waypoints.clear();
                fighting.blockedSince = fighting.nextRepath = 0;
                fighting.lastDuelProgressAt = now;
                fighting.update("paused", "关闭聊天框后继续战斗");
                return;
            }
            if (player.getInventory().getSelectedSlot() != fighting.selectedSlot || client.options.keyUse.isDown()
                    || client.options.keyAttack.isDown() || (player.isUsingItem() && !usingExpectedItem(fighting))) {
                throw new IllegalStateException("玩家已接管战斗操作");
            }
            if (fighting.use == Use.SHIELD && !usingExpectedItem(fighting)) fighting.use = Use.NONE;
            if (fighting.duel && duelDamageStalled(fighting, now)) {
                finish(fighting, "stuck", "持续攻击未观察到对手受伤，请检查服务器 PVP 设置或保护区域");
                return;
            }
            int melee = fighting.mode == Mode.AUTO || fighting.mode == Mode.MELEE ? meleeSlot(player, fighting.duel) : -1;
            int ranged = fighting.mode == Mode.MELEE ? -1 : rangedSlot(player, fighting.mode);
            LivingEntity first = remaining.getFirst();
            if (fighting.defensive && isFusing(first)) switchTarget(fighting, first);
            if (fighting.use == Use.BOW || fighting.use == Use.CROSSBOW) {
                ItemStack charging = player.getMainHandItem();
                if (!usingExpectedItem(fighting) || !safeAmmo(player, charging)) {
                    throw new IllegalStateException("远程武器蓄力被中断或弹药已变化");
                }
                ranged = fighting.selectedSlot;
                if (remaining.contains(fighting.target) && shoot(fighting, fighting.target, ranged)) return;
                stopUse(fighting, false);
            }
            Vec3 eye = player.getEyePosition();
            for (LivingEntity target : remaining) {
                if (ranged >= 0 && (target.distanceTo(player) >= RANGED_DISTANCE || melee < 0)
                        && shoot(fighting, target, ranged)) return;
                if (melee < 0) continue;
                int slot = safeMeleeSlot(fighting, target, melee);
                Vec3 aim = target.getBoundingBox().getCenter();
                if (slot >= 0 && player.isWithinAttackRange(player.getInventory().getItem(slot), target.getBoundingBox(), 0)
                        && clearLine(fighting, eye, aim) && unobstructed(fighting, target, eye, aim)) {
                    switchTarget(fighting, target);
                    strike(fighting, aim, slot);
                    return;
                }
                if (ranged >= 0 && target.distanceTo(player) < RANGED_DISTANCE && shoot(fighting, target, ranged)) return;
            }
            stopUse(fighting, false);
            if (melee < 0 && ranged < 0) throw new IllegalStateException("快捷栏没有可用武器或远程弹药");
            if (!remaining.contains(fighting.target)) switchTarget(fighting, remaining.getFirst());
            pursue(fighting, now, melee);
        } catch (RuntimeException failure) {
            finish(fighting, "safety_stop", failure.getMessage());
        }
    }

    private static boolean duelDamageStalled(Task fighting, long now) {
        LivingEntity opponent = fighting.target;
        float health = opponent.getHealth();
        if (fighting.strikes + fighting.shots == 0 || health < fighting.lastDuelHealth || opponent.hurtTime > 0) {
            fighting.lastDuelProgressAt = now;
        }
        fighting.lastDuelHealth = health;
        return now - fighting.lastDuelProgressAt >= DUEL_NO_DAMAGE_NANOS;
    }

    private static List<LivingEntity> observeTargets(Task fighting) {
        List<LivingEntity> remaining = new ArrayList<>();
        for (FightTarget target : fighting.targets) {
            LivingEntity entity = target.entity;
            boolean defeated = entity.isDeadOrDying() || entity.getRemovalReason() == Entity.RemovalReason.KILLED;
            if (!target.state.equals("pending") && (!target.state.equals("unreachable") || !defeated)) continue;
            target.snapshot = targetJson(entity, dimension(fighting.level), fighting.player);
            if (entity == fighting.target) fighting.targetSnapshot = target.snapshot;
            if (defeated) {
                target.state = "defeated";
            } else if (!(fighting.duel ? duelOpponent(fighting.player, entity) : eligible(fighting.player, entity))
                    || fighting.level.getEntity(entity.getId()) != entity
                    || entity.distanceToSqr(fighting.player) > MAX_RADIUS * MAX_RADIUS) {
                target.state = "lost";
            } else {
                remaining.add(entity);
            }
        }
        remaining.sort(fighting.defensive ? threatPriority(fighting.player)
            : Comparator.comparingDouble(entity -> entity.distanceToSqr(fighting.player)));
        return remaining;
    }

    private void finishGroup(Task fighting) {
        int defeated = fighting.defeatedCount();
        if (defeated == fighting.targets.size()) {
            if (fighting.duel) fighting.outcome = "win";
            finish(fighting, "completed", "已确认击败 " + defeated + " 只目标");
            return;
        }
        boolean stuck = fighting.targets.stream().anyMatch(target -> target.state.equals("unreachable"));
        finish(fighting, stuck ? "stuck" : "target_lost", "已确认击败 " + defeated + "/" + fighting.targets.size()
            + " 只目标，剩余目标失去踪迹或无法安全接近");
    }

    private void switchTarget(Task fighting, LivingEntity target) {
        if (target == fighting.target) return;
        stopUse(fighting, false);
        holdPosition(fighting);
        fighting.target = target;
        fighting.targetSnapshot = targetJson(target, dimension(fighting.level), fighting.player);
        fighting.lastProgress = fighting.player.position();
    }

    private static boolean eligible(LocalPlayer player, Entity entity) {
        return entity instanceof LivingEntity living && entity instanceof Enemy
            && entity.isAlive() && entity.isPickable() && entity.isAttackable() && !entity.isInvulnerable()
            && !living.isDeadOrDying() && !entity.isAlliedTo(player) && !player.isAlliedTo(entity)
            && !(entity instanceof OwnableEntity owned && owned.getOwnerReference() != null);
    }

    private static boolean duelOpponent(LocalPlayer player, Entity entity) {
        return entity instanceof Player opponent && opponent != player && opponent.isAlive() && opponent.isAttackable()
            && !opponent.isSpectator() && !opponent.isCreative() && player.canHarmPlayer(opponent);
    }

    private void checkPlayer() {
        LocalPlayer player = client.player;
        if (player == null || client.level == null || client.gameMode == null || !player.isAlive() || player.isSpectator()) {
            throw new IllegalStateException("当前玩家不能执行战斗");
        }
        if (player.isInWater() || player.isInLava() || player.isPassenger() || player.getAbilities().flying) {
            throw new IllegalStateException("战斗只支持地面移动");
        }
        if (client.isPaused() || (ClientScreen.current(client) != null && !(ClientScreen.current(client) instanceof ChatScreen))
                || player.containerMenu != player.inventoryMenu || !player.inventoryMenu.getCarried().isEmpty()) {
            throw new IllegalStateException("请先关闭界面并放下光标上的物品");
        }
    }

    private static int meleeSlot(LocalPlayer player, boolean duel) {
        var inventory = player.getInventory();
        int selected = inventory.getSelectedSlot();
        if (!duel && weaponType(inventory.getItem(selected)) > 0) return selected;
        int best = inventory.getItem(selected).isEmpty() ? selected : -1;
        double score = best < 0 ? -1 : 0;
        for (int slot = 0; slot < 9; slot++) {
            ItemStack item = inventory.getItem(slot);
            int type = weaponType(item);
            if (duel && (item.is(Items.MACE) || item.is(Items.TRIDENT))) type = 1;
            if (!item.isEmpty() && (type == 0 || item.isBroken())) continue;
            double candidate = duel && type > 0 ? meleeDamage(item) : type;
            if (candidate > score || (candidate == score && slot == selected)) {
                best = slot;
                score = candidate;
            }
        }
        return best;
    }

    private static double meleeDamage(ItemStack stack) {
        return 1 + stack.getOrDefault(DataComponents.ATTRIBUTE_MODIFIERS, net.minecraft.world.item.component.ItemAttributeModifiers.EMPTY)
            .modifiers().stream()
            .filter(entry -> entry.slot().equals(EquipmentSlotGroup.MAINHAND) && entry.attribute().equals(Attributes.ATTACK_DAMAGE))
            .mapToDouble(entry -> entry.modifier().amount()).sum();
    }

    private static int weaponType(ItemStack stack) {
        if (!stack.getItem().builtInRegistryHolder().getRegisteredName().startsWith("minecraft:")) return 0;
        if (stack.is(ItemTags.SWORDS)) return 2;
        return stack.is(ItemTags.AXES) ? 1 : 0;
    }

    private static int safeMeleeSlot(Task fighting, LivingEntity target, int preferred) {
        var inventory = fighting.player.getInventory();
        if (!inventory.getItem(preferred).is(ItemTags.SWORDS)
                || !sweepBlocked(fighting, target, fighting.player.position())) return preferred;
        int empty = -1;
        for (int slot = 0; slot < 9; slot++) {
            ItemStack stack = inventory.getItem(slot);
            if (!stack.is(ItemTags.SWORDS) && weaponType(stack) == 1) return slot;
            if (empty < 0 && stack.isEmpty()) empty = slot;
        }
        return empty;
    }

    private static boolean sweepBlocked(Task fighting, LivingEntity target, Vec3 position) {
        // Check the vanilla sweep area with a small margin for client/server position differences.
        return !fighting.level.getEntities(fighting.player, target.getBoundingBox().inflate(1.25, 0.5, 1.25),
            entity -> entity != target && entity instanceof LivingEntity && entity.isAlive()
                && entity.distanceToSqr(position) <= 3.25 * 3.25
                && (fighting.duel || !eligible(fighting.player, entity))).isEmpty();
    }

    private static int rangedSlot(LocalPlayer player, Mode mode) {
        var inventory = player.getInventory();
        int best = -1;
        int score = 0;
        for (int slot = 0; slot < 9; slot++) {
            ItemStack item = inventory.getItem(slot);
            int rank = item.is(Items.BOW) && mode != Mode.CROSSBOW ? 2
                : item.is(Items.CROSSBOW) && mode != Mode.BOW ? (CrossbowItem.isCharged(item) ? 3 : 1) : 0;
            if (rank == 0 || !safeAmmo(player, item) || player.getCooldowns().isOnCooldown(item)) continue;
            if (rank > score || (rank == score && slot == inventory.getSelectedSlot())) {
                best = slot;
                score = rank;
            }
        }
        return best;
    }

    private static boolean safeAmmo(LocalPlayer player, ItemStack item) {
        if (item.is(Items.CROSSBOW)) {
            if (item.getOrDefault(DataComponents.ENCHANTMENTS, ItemEnchantments.EMPTY).keySet().stream()
                    .anyMatch(enchantment -> enchantment.is(Enchantments.MULTISHOT) || enchantment.is(Enchantments.PIERCING))) return false;
            if (CrossbowItem.isCharged(item)) {
                var loaded = item.get(DataComponents.CHARGED_PROJECTILES);
                return loaded != null && loaded.items().size() == 1 && !loaded.contains(Items.FIREWORK_ROCKET);
            }
        }
        ItemStack ammo = player.getProjectile(item);
        return ammo.is(ItemTags.ARROWS) || (ammo.isEmpty() && player.isCreative());
    }

    private boolean shoot(Task fighting, LivingEntity target, int slot) {
        LocalPlayer player = fighting.player;
        ItemStack item = player.getInventory().getItem(slot);
        boolean bow = item.is(Items.BOW);
        Vec3 aim = CombatBallistics.aim(fighting.level, player, target,
            bow ? CombatBallistics.BOW_SPEED : CombatBallistics.CROSSBOW_SPEED);
        if (aim == null) return false;
        switchTarget(fighting, target);
        holdPosition(fighting);
        if (fighting.use == Use.SHIELD || (fighting.use != Use.NONE && fighting.selectedSlot != slot)) stopUse(fighting, false);
        if (equip(fighting, slot)) {
            fighting.update("aiming", "正在切换远程武器");
            return true;
        }
        face(player, aim);
        fighting.weapon = bow ? "bow" : "crossbow";
        if (!player.onGround() || player.tickCount < fighting.nextShotTick) return true;
        if (fighting.use != Use.NONE && !usingExpectedItem(fighting)) {
            stopUse(fighting, false);
            throw new IllegalStateException("蓄力被中断");
        }
        if (bow && fighting.use == Use.BOW && player.getTicksUsingItem() >= 21) {
            syncLook(player);
            stopUse(fighting, true);
        } else if (!bow && fighting.use == Use.CROSSBOW && CrossbowItem.isCharged(item)) {
            stopUse(fighting, true);
            fighting.nextShotTick = player.tickCount + 2;
            return true;
        } else if (!bow && fighting.use == Use.NONE && CrossbowItem.isCharged(item)) {
            syncLook(player);
            if (!client.gameMode.useItem(player, InteractionHand.MAIN_HAND).consumesAction()) {
                throw new IllegalStateException("无法发射弩");
            }
        } else {
            if (fighting.use == Use.NONE) beginUse(fighting, bow ? Use.BOW : Use.CROSSBOW);
            if (player.tickCount - fighting.useStartedTick > 65) throw new IllegalStateException("武器蓄力未获确认");
            fighting.update("charging", bow ? "正在拉弓" : "正在装填弩");
            return true;
        }
        fighting.shots++;
        fighting.nextShotTick = player.tickCount + 10;
        fighting.update("shooting", "已提交射击，等待目标状态更新");
        return true;
    }

    private void strike(Task fighting, Vec3 aim, int slot) {
        LocalPlayer player = fighting.player;
        holdPosition(fighting);
        face(player, aim);
        fighting.weapon = "melee";
        if (fighting.use != Use.NONE && fighting.use != Use.SHIELD) stopUse(fighting, false);
        if (equip(fighting, slot)) {
            fighting.update("cooldown", "等待近战武器就绪");
            return;
        }
        if (player.tickCount == fighting.sprintStoppedAtTick) return;
        if (player.getAttackStrengthScale(0) < 1 || player.cannotAttackWithItem(player.getMainHandItem(), 0)) {
            ItemStack shield = player.getOffhandItem();
            if (fighting.use == Use.NONE && shield.is(Items.SHIELD) && !player.getCooldowns().isOnCooldown(shield)) {
                syncLook(player);
                if (beginUse(fighting, Use.SHIELD)) fighting.blocksRaised++;
            }
            fighting.update(fighting.use == Use.SHIELD ? "blocking" : "cooldown",
                fighting.use == Use.SHIELD ? "举盾等待攻击冷却" : "等待攻击冷却");
            return;
        }
        if (fighting.use == Use.SHIELD) {
            stopUse(fighting, true);
            return;
        }
        client.gameMode.attack(player, fighting.target);
        PlayerSwing.attack(player);
        fighting.strikes++;
        fighting.update("attacking", "已挥击，等待目标状态更新");
    }

    private void holdPosition(Task fighting) {
        releaseMovement(fighting);
        fighting.waypoints.clear();
        fighting.blockedSince = fighting.nextRepath = 0;
    }

    private boolean equip(Task fighting, int slot) {
        if (fighting.selectedSlot == slot) return false;
        select(fighting.player, slot);
        fighting.selectedSlot = slot;
        return true;
    }

    private boolean beginUse(Task fighting, Use use) {
        InteractionHand hand = use == Use.SHIELD ? InteractionHand.OFF_HAND : InteractionHand.MAIN_HAND;
        fighting.use = use;
        if (!client.gameMode.useItem(fighting.player, hand).consumesAction()) {
            fighting.use = Use.NONE;
            if (use == Use.SHIELD) return false;
            throw new IllegalStateException("无法开始远程武器蓄力");
        }
        fighting.useStartedTick = fighting.player.tickCount;
        return true;
    }

    private static boolean usingExpectedItem(Task fighting) {
        return usingExpectedItem(fighting.player, fighting.use);
    }

    private static boolean usingExpectedItem(LocalPlayer player, Use use) {
        if (!player.isUsingItem()) return false;
        return switch (use) {
            case SHIELD -> player.getUsedItemHand() == InteractionHand.OFF_HAND && player.getUseItem().is(Items.SHIELD);
            case BOW -> player.getUsedItemHand() == InteractionHand.MAIN_HAND && player.getUseItem().is(Items.BOW);
            case CROSSBOW -> player.getUsedItemHand() == InteractionHand.MAIN_HAND && player.getUseItem().is(Items.CROSSBOW);
            case NONE -> false;
        };
    }

    private void stopUse(Task fighting, boolean release) {
        Use use = fighting.use;
        fighting.use = Use.NONE;
        LocalPlayer player = fighting.player;
        if (use == Use.NONE || client.player != player || client.level != fighting.level || client.gameMode == null) return;
        if (release || use == Use.SHIELD) {
            if (usingExpectedItem(player, use)) client.gameMode.releaseUsingItem(player);
            return;
        }
        // Releasing a drawn bow fires it. Changing slots cancels main-hand use on the server.
        int selected = player.getInventory().getSelectedSlot();
        if (selected == fighting.selectedSlot) {
            player.connection.send(new ServerboundSetCarriedItemPacket((selected + 1) % 9));
        }
        player.connection.send(new ServerboundSetCarriedItemPacket(selected));
        if (usingExpectedItem(player, use)) player.stopUsingItem();
    }

    private static void syncLook(LocalPlayer player) {
        player.connection.send(new ServerboundMovePlayerPacket.Rot(
            player.getYRot(), player.getXRot(), player.onGround(), player.horizontalCollision));
    }

    private void pursue(Task fighting, long now, int melee) {
        LocalPlayer player = fighting.player;
        LivingEntity target = fighting.target;
        boolean grounded = player.onGround();
        while (grounded && !fighting.waypoints.isEmpty()) {
            var step = fighting.waypoints.peek();
            if (Math.hypot(step.centerX() - player.getX(), step.centerZ() - player.getZ()) > 0.22
                    || Math.abs(step.y() - player.getY()) > 0.25) break;
            fighting.waypoints.remove();
        }
        if (grounded && (fighting.nextRepath == 0 || now - fighting.nextRepath >= 0)) {
            var feet = player.blockPosition();
            var start = new FollowPathfinder.Point(feet.getX(), player.getY(), feet.getZ());
            double reach = Math.max(0.5, Math.min(3.0, player.entityInteractionRange()) - REACH_MARGIN);
            Vec3 aim = target.getBoundingBox().getCenter();
            boolean requiresSafeSweep = melee >= 0 && safeMeleeSlot(fighting, target, melee) < 0;
            var route = FollowPathfinder.find(terrain.get(), start, target.getX(), target.getY(), target.getZ(), reach, point -> {
                if (point.equals(start)) return false;
                Vec3 eye = new Vec3(point.centerX(), point.y() + player.getEyeHeight(), point.centerZ());
                return target.getBoundingBox().distanceToSqr(eye) <= reach * reach
                    && clearLine(fighting, eye, aim) && unobstructed(fighting, target, eye, aim)
                    && (!requiresSafeSweep || !sweepBlocked(fighting, target, eye.add(0, -player.getEyeHeight(), 0)));
            });
            fighting.waypoints.clear();
            fighting.waypoints.addAll(route.steps());
            fighting.nextRepath = now + REPATH_NANOS;
        }
        var next = fighting.waypoints.peek();
        if (next == null || (grounded && !canStep.test(player.position(), next))) {
            releaseMovement(fighting);
            fighting.update("pathfinding", "正在寻找安全的近战站位");
        } else {
            double dx = next.centerX() - player.getX();
            double dz = next.centerZ() - player.getZ();
            double horizontal = Math.hypot(dx, dz);
            player.setYRot((float) Math.toDegrees(Math.atan2(-dx, dz)));
            client.options.keyJump.setDown(grounded && next.y() - player.getY() > 0.6 && horizontal <= 1.35);
            boolean forward = horizontal > 0.12;
            client.options.keyUp.setDown(forward);
            fighting.driving = true;
            boolean sprint = forward && canSprintAlongRoute(fighting, next, dx, dz, horizontal);
            setSprintRequested(fighting, sprint);
            fighting.update("pursuing", sprint ? "正在疾跑追击目标" : "正在追击目标");
        }
        if (fighting.lastProgress.distanceToSqr(player.position()) > 0.16 || fighting.blockedSince == 0) {
            fighting.lastProgress = player.position();
            fighting.blockedSince = now;
        } else if (now - fighting.blockedSince >= (fighting.duel ? DUEL_ROUTE_STALL_NANOS : STALL_NANOS)) {
            fighting.targets.stream().filter(candidate -> candidate.entity == target).findFirst().orElseThrow().state = "unreachable";
            holdPosition(fighting);
        }
    }

    private static boolean canSprintAlongRoute(Task fighting, FollowPathfinder.Point next, double dx, double dz, double horizontal) {
        LocalPlayer player = fighting.player;
        if (!player.onGround() || player.isUsingItem() || player.isCrouching() || player.horizontalCollision
                || player.getFoodData().getFoodLevel() <= 6 || Math.abs(next.y() - player.getY()) > 0.1
                || fighting.target.distanceTo(player) <= Math.max(SPRINT_BRAKE_DISTANCE, player.entityInteractionRange() + 1)
                || fighting.waypoints.size() < 2) return false;
        // Leave room to slow down before corners, jumps, drops and the final combat position.
        var steps = fighting.waypoints.iterator();
        steps.next();
        var after = steps.next();
        int stepX = after.x() - next.x();
        int stepZ = after.z() - next.z();
        return Math.abs(after.y() - next.y()) <= 0.1
            && dx * stepX + dz * stepZ >= 0.9 * horizontal * Math.hypot(stepX, stepZ);
    }

    private static boolean clearLine(Task fighting, Vec3 eye, Vec3 aim) {
        return clearLine(fighting.level, fighting.player, eye, aim);
    }

    private static boolean clearLine(ClientLevel level, LocalPlayer player, Vec3 eye, Vec3 aim) {
        return level.clip(new ClipContext(eye, aim, ClipContext.Block.COLLIDER, ClipContext.Fluid.NONE, player))
            .getType() == HitResult.Type.MISS;
    }

    private static boolean unobstructed(Task fighting, LivingEntity target, Vec3 eye, Vec3 aim) {
        var hit = ProjectileUtil.getEntityHitResult(fighting.player, eye, aim,
            new AABB(eye, aim).inflate(1),
            entity -> entity.isPickable() && !entity.isSpectator(), eye.distanceToSqr(aim));
        return hit != null && hit.getEntity() == target;
    }

    private static void face(LocalPlayer player, Vec3 aim) {
        Vec3 delta = aim.subtract(player.getEyePosition());
        player.setYRot((float) Math.toDegrees(Math.atan2(-delta.x, delta.z)));
        player.setXRot((float) -Math.toDegrees(Math.atan2(delta.y, Math.hypot(delta.x, delta.z))));
    }

    private void finish(Task fighting, String state, String message) {
        cancelSurvival.run();
        fighting.active = false;
        fighting.update(state, message == null ? "战斗已停止" : message);
        if (fighting.duel) {
            duelResult = new JsonObject();
            duelResult.addProperty("id", fighting.id.toString());
            duelResult.addProperty("outcome", fighting.outcome);
            duelResult.addProperty("state", state);
            duelResult.addProperty("message", fighting.message);
            duelResult.addProperty("opponent", fighting.target.getName().getString());
            duelResult.addProperty("opponentHealth", fighting.target.getHealth());
            duelResult.addProperty("botHealth", fighting.player.getHealth());
            duelResult.addProperty("strikes", fighting.strikes);
            duelResult.addProperty("shots", fighting.shots);
        }
        shutdown();
        ticker = null;
        releaseMovement(fighting);
        stopUse(fighting, false);
        if (fighting.selectedSlot != fighting.originalSlot && client.player == fighting.player
                && client.level == fighting.level && fighting.player.getInventory().getSelectedSlot() == fighting.selectedSlot) {
            select(fighting.player, fighting.originalSlot);
        }
    }

    private void releaseMovement(Task fighting) {
        if (!fighting.driving) return;
        client.options.keyUp.setDown(false);
        client.options.keyJump.setDown(false);
        setSprintRequested(fighting, false);
        fighting.driving = false;
    }

    private void setSprintRequested(Task fighting, boolean requested) {
        boolean releasing = fighting.sprintRequested && !requested;
        fighting.sprintRequested = requested;
        if (releasing && fighting.player == client.player && fighting.level == client.level && fighting.player.isSprinting()) {
            fighting.player.setSprinting(false);
            // Let the vanilla player tick send the sprint release before sending a melee attack.
            fighting.sprintStoppedAtTick = fighting.player.tickCount;
        }
    }

    private static void select(LocalPlayer player, int slot) {
        player.getInventory().setSelectedSlot(slot);
        player.connection.send(new ServerboundSetCarriedItemPacket(slot));
    }

    private static String string(JsonObject body, String key) {
        JsonElement value = body.get(key);
        if (value == null || !value.isJsonPrimitive() || !value.getAsJsonPrimitive().isString()) {
            throw new IllegalArgumentException(key + " 必须是字符串");
        }
        return value.getAsString();
    }

    private static UUID uuid(JsonObject body, String key) {
        String value = string(body, key);
        if (!UUID_PATTERN.matcher(value).matches()) throw new IllegalArgumentException(key + " 必须是有效 UUID");
        return UUID.fromString(value);
    }

    private static int integer(JsonObject body, String key, int min, int max) {
        JsonElement value = body.get(key);
        if (value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber()) {
            try {
                int number = value.getAsBigDecimal().intValueExact();
                if (number >= min && number <= max) return number;
            } catch (ArithmeticException | NumberFormatException ignored) {
                // Reject fractional and out-of-range JSON numbers.
            }
        }
        throw new IllegalArgumentException(key + " 超出整数范围");
    }

    private static String dimension(ClientLevel level) {
        return level.dimension().identifier().toString();
    }

    private static JsonObject targetJson(LivingEntity target, String dimension, LocalPlayer player) {
        JsonObject json = new JsonObject();
        json.addProperty("entityId", target.getId());
        json.addProperty("entityUuid", target.getUUID().toString());
        json.addProperty("dimension", dimension);
        json.addProperty("type", target.getType().builtInRegistryHolder().getRegisteredName());
        json.addProperty("name", target.getName().getString());
        json.addProperty("health", target.getHealth());
        json.addProperty("distance", Math.sqrt(target.distanceToSqr(player)));
        return json;
    }

    private record OutgoingChat(LocalPlayer player, ClientLevel level, String server, String message, long sentAt) {}

    private static final class DuelInvitation {
        final UUID id;
        final UUID sender;
        final String name;
        final String message;
        final ClientLevel level;
        final long createdAt;
        boolean claimed;

        DuelInvitation(UUID id, UUID sender, String name, String message, ClientLevel level, long createdAt) {
            this.id = id;
            this.sender = sender;
            this.name = name;
            this.message = message;
            this.level = level;
            this.createdAt = createdAt;
        }
    }

    private static final class FightTarget {
        final LivingEntity entity;
        JsonObject snapshot;
        String state = "pending";

        FightTarget(LivingEntity entity, ClientLevel level, LocalPlayer player) {
            this.entity = entity;
            this.snapshot = targetJson(entity, dimension(level), player);
        }
    }

    private static final class Task {
        private final UUID id;
        private final LocalPlayer player;
        private final ClientLevel level;
        private final List<FightTarget> targets = new ArrayList<>();
        private LivingEntity target;
        private final int originalSlot;
        private final Mode mode;
        private final Trigger trigger;
        private final boolean defensive;
        private final boolean duel;
        private final int timeoutSeconds;
        private final long startedAt = System.nanoTime();
        private final ArrayDeque<FollowPathfinder.Point> waypoints = new ArrayDeque<>();
        private JsonObject targetSnapshot;
        private boolean active = true;
        private boolean respawnRequested;
        private boolean driving;
        private boolean sprintRequested;
        private int sprintStoppedAtTick = -1;
        private int selectedSlot;
        private Use use = Use.NONE;
        private int useStartedTick;
        private int nextShotTick;
        private int strikes;
        private int shots;
        private int blocksRaised;
        private String weapon = "none";
        private String state = "pursuing";
        private String message = "已锁定战斗目标";
        private Vec3 lastProgress;
        private long blockedSince;
        private long nextRepath;
        private long lastDuelProgressAt = startedAt;
        private float lastDuelHealth;
        private String outcome = "interrupted";

        private Task(UUID id, LocalPlayer player, ClientLevel level, List<LivingEntity> targets, Mode mode, Trigger trigger) {
            this.id = id;
            this.player = player;
            this.level = level;
            for (LivingEntity entity : targets) this.targets.add(new FightTarget(entity, level, player));
            this.target = targets.getFirst();
            this.originalSlot = player.getInventory().getSelectedSlot();
            this.selectedSlot = originalSlot;
            this.mode = mode;
            this.trigger = trigger;
            this.defensive = trigger == Trigger.RETALIATION || trigger == Trigger.CREEPER_THREAT;
            this.duel = trigger == Trigger.DUEL;
            this.lastDuelHealth = target.getHealth();
            this.timeoutSeconds = Math.min(90, 30 + (targets.size() - 1) * 5);
            this.lastProgress = player.position();
            this.targetSnapshot = targetJson(target, dimension(level), player);
        }

        private int defeatedCount() {
            return (int) targets.stream().filter(target -> target.state.equals("defeated")).count();
        }

        private void update(String state, String message) {
            this.state = state;
            this.message = message;
        }
    }
}
