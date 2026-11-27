package com.controlme.mod;

import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.component.DataComponents;
import net.minecraft.network.protocol.game.ServerboundSetCarriedItemPacket;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.effect.MobEffects;
import net.minecraft.world.entity.player.Inventory;
import net.minecraft.world.inventory.ContainerInput;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.item.Items;

import java.util.function.BooleanSupplier;

/** Owns one vanilla food use at a time, on the Minecraft client thread. */
final class AutoEatController {
    private static final int HUNGRY = 14;
    private static final int REGEN_FOOD = 18;
    private static final int RETRY_TICKS = 40;
    private static final int RECOVERY_TICKS = 100;

    private final Minecraft client;
    private LocalPlayer player;
    private ClientLevel level;
    private Meal meal;
    private Meal pendingRestore;
    private int retryAt;
    private int mealSettlesAt;
    private int recoverUntil;
    private float recoveryHealth;
    private boolean recovering;

    AutoEatController(Minecraft client) {
        this.client = client;
    }

    boolean isActive() {
        return meal != null || recovering;
    }

    String activity() {
        return meal == null ? "recovering_health" : "eating";
    }

    String message() {
        return meal == null ? "正在等待生命恢复" : "正在进食：" + meal.food.getHoverName().getString();
    }

    boolean ownsItemUse() {
        return meal != null && meal.duration > 0 && samePlayer()
            && player.isUsingItem() && player.getUsedItemHand() == InteractionHand.MAIN_HAND
            && ItemStack.isSameItemSameComponents(player.getUseItem(), meal.food);
    }

    void cancel() {
        if (meal != null && samePlayer()) finishMeal(false);
        meal = null;
        recovering = false;
        recoverUntil = 0;
    }

    boolean tick(boolean enabled, boolean inCombat, boolean nearbyCombatThreat, boolean ownsCurrentUse,
                 BooleanSupplier yieldControls) {
        if (!samePlayer()) {
            player = client.player;
            level = client.level;
            meal = null;
            pendingRestore = null;
            retryAt = mealSettlesAt = recoverUntil = 0;
            recovering = false;
        }
        restoreSwappedItems();
        if (!enabled || !canEatHere()) {
            if (meal != null) finishMeal(false);
            recovering = false;
            recoverUntil = 0;
            return false;
        }
        if (meal != null && advanceMeal()) return true;
        int hunger = player.getFoodData().getFoodLevel();
        float health = player.getHealth();
        if (health < recoveryHealth) recoverUntil = 0;
        boolean critical = isCritical(health, player.getMaxHealth());
        boolean injured = health <= player.getMaxHealth() * 0.60F;
        boolean needsFood = injured || hunger <= HUNGRY;
        boolean canInterrupt = !inCombat || !nearbyCombatThreat || injured || hunger <= 6;
        if (needsFood && canInterrupt && pendingRestore == null && player.tickCount >= retryAt
                && (!player.isUsingItem() || ownsCurrentUse)) {
            int slot = findFood(player, hunger, critical);
            if (slot >= 0 && yieldControls.getAsBoolean()) {
                if (startMeal(slot)) {
                    recovering = false;
                    return true;
                }
                retryAt = player.tickCount + RETRY_TICKS;
            }
        }
        recovering = (health <= 6 || hunger <= 6) && player.tickCount < mealSettlesAt
            || player.tickCount < recoverUntil && hunger >= REGEN_FOOD && health <= 6;
        return recovering;
    }

    private boolean samePlayer() {
        return player == client.player && level == client.level;
    }

    private boolean canEatHere() {
        return player != null && level != null && client.gameMode != null && player.isAlive()
            && !player.isSpectator() && !player.isCreative() && !client.isPaused() && ClientScreen.current(client) == null
            && player.containerMenu == player.inventoryMenu && player.inventoryMenu.getCarried().isEmpty()
            && !player.isInLava() && !player.isUnderWater() && !player.getAbilities().flying
            && !client.options.keyAttack.isDown() && !client.options.keyUse.isDown();
    }

    private static boolean isCritical(float health, float maxHealth) {
        return health <= 6 || health <= maxHealth * 0.30F;
    }

    private static int findFood(LocalPlayer player, int hunger, boolean critical) {
        var inventory = player.getInventory();
        int selected = inventory.getSelectedSlot();
        boolean canUseGolden = critical && !(player.hasEffect(MobEffects.REGENERATION) && player.getAbsorptionAmount() > 0);
        int bestSlot = -1;
        float bestScore = Float.NEGATIVE_INFINITY;
        for (int slot = 0; slot < Inventory.INVENTORY_SIZE; slot++) {
            ItemStack stack = inventory.getItem(slot);
            var food = stack.get(DataComponents.FOOD);
            var use = stack.get(DataComponents.CONSUMABLE);
            if (food == null || use == null || !food.equals(stack.getItem().components().get(DataComponents.FOOD))
                    || !use.equals(stack.getItem().components().get(DataComponents.CONSUMABLE))
                    || !stack.getItem().builtInRegistryHolder().getRegisteredName().startsWith("minecraft:")
                    || !player.canEat(food.canAlwaysEat()) || player.getCooldowns().isOnCooldown(stack)) continue;
            boolean golden = stack.is(Items.GOLDEN_APPLE) || stack.is(Items.ENCHANTED_GOLDEN_APPLE);
            if (golden ? !canUseGolden : hunger >= 20 || !use.onConsumeEffects().isEmpty()
                    || stack.is(Items.SUSPICIOUS_STEW)) continue;
            float score = Math.min(20 - hunger, food.nutrition()) + food.saturation() * 0.5F;
            if (golden) score += stack.is(Items.GOLDEN_APPLE) ? 100 : 90;
            if (score > bestScore || (score == bestScore && (slot == selected
                    || Inventory.isHotbarSlot(slot) && !Inventory.isHotbarSlot(bestSlot)))) {
                bestSlot = slot;
                bestScore = score;
            }
        }
        return bestSlot;
    }

    private boolean startMeal(int source) {
        if (player.isUsingItem()) return false;
        var inventory = player.getInventory();
        int previous = inventory.getSelectedSlot();
        int hotbar = Inventory.isHotbarSlot(source) ? source : previous;
        int menuSlot = source == hotbar ? -1 : player.inventoryMenu.findSlot(inventory, source).orElse(-1);
        if (source != hotbar && menuSlot < 0) return false;
        Meal next = new Meal(source, menuSlot, hotbar, previous, inventory.getItem(source).copy(),
            inventory.getItem(hotbar).copy(), player.tickCount);
        if (menuSlot >= 0) swap(next);
        if (!ItemStack.matches(inventory.getItem(hotbar), next.food)
                || menuSlot >= 0 && !ItemStack.matches(inventory.getItem(source), next.displaced)) return false;
        select(hotbar);
        meal = next;
        return true;
    }

    private boolean advanceMeal() {
        if (player.getInventory().getSelectedSlot() != meal.hotbar || player.isUsingItem() && !ownsItemUse()) {
            finishMeal(false);
            return false;
        }
        int elapsed = player.tickCount - meal.phaseTick;
        if (meal.duration == 0) {
            if (!ItemStack.matches(player.getMainHandItem(), meal.food)) {
                finishMeal(false);
                return false;
            }
            if (elapsed < (meal.menuSlot >= 0 ? 3 : 1)) return true;
            meal.duration = meal.food.getUseDuration(player);
            meal.phaseTick = player.tickCount;
            if (client.gameMode.useItem(player, InteractionHand.MAIN_HAND).consumesAction() && ownsItemUse()) return true;
            finishMeal(false);
            return false;
        }
        if (elapsed <= meal.duration + 20 && ownsItemUse()) return true;
        ItemStack held = player.getMainHandItem();
        boolean consumed = !ownsItemUse() && isMealResult(held, meal);
        if (!consumed && !ownsItemUse() && elapsed >= meal.duration - 1 && elapsed <= meal.duration + 10
                && ItemStack.matches(held, meal.food)) return true;
        finishMeal(consumed);
        return false;
    }

    private static boolean isMealResult(ItemStack held, Meal eating) {
        if (eating.food.getCount() > 1) {
            return held.getCount() == eating.food.getCount() - 1
                && ItemStack.isSameItemSameComponents(held, eating.food);
        }
        var remainder = eating.food.get(DataComponents.USE_REMAINDER);
        return remainder == null ? held.isEmpty() : ItemStack.matches(held, remainder.convertInto().create());
    }

    private void finishMeal(boolean consumed) {
        Meal eating = meal;
        if (ownsItemUse() && client.gameMode != null) client.gameMode.releaseUsingItem(player);
        meal = null;
        if (eating.menuSlot >= 0) pendingRestore = eating;
        restoreSwappedItems();
        if (client.gameMode == null) return;
        if (player.getInventory().getSelectedSlot() == eating.hotbar) select(eating.previous);
        retryAt = player.tickCount + (consumed ? 8 : RETRY_TICKS);
        if (consumed) {
            mealSettlesAt = retryAt;
            recoverUntil = player.tickCount + RECOVERY_TICKS;
            recoveryHealth = player.getHealth();
        }
    }

    private void restoreSwappedItems() {
        if (pendingRestore == null || !player.isAlive() || client.gameMode == null
                || player.containerMenu != player.inventoryMenu || !player.inventoryMenu.getCarried().isEmpty()
                || player.isUsingItem()) return;
        Meal eating = pendingRestore;
        pendingRestore = null;
        var inventory = player.getInventory();
        ItemStack held = inventory.getItem(eating.hotbar);
        if (ItemStack.matches(inventory.getItem(eating.source), eating.displaced)
                && (ItemStack.matches(held, eating.food) || isMealResult(held, eating))) swap(eating);
    }

    private void swap(Meal eating) {
        client.gameMode.handleContainerInput(player.inventoryMenu.containerId, eating.menuSlot,
            eating.hotbar, ContainerInput.SWAP, player);
    }

    private void select(int slot) {
        if (player.getInventory().getSelectedSlot() == slot) return;
        player.getInventory().setSelectedSlot(slot);
        player.connection.send(new ServerboundSetCarriedItemPacket(slot));
    }

    private static final class Meal {
        final int source;
        final int menuSlot;
        final int hotbar;
        final int previous;
        final ItemStack food;
        final ItemStack displaced;
        int phaseTick;
        int duration;

        Meal(int source, int menuSlot, int hotbar, int previous, ItemStack food, ItemStack displaced, int phaseTick) {
            this.source = source;
            this.menuSlot = menuSlot;
            this.hotbar = hotbar;
            this.previous = previous;
            this.food = food;
            this.displaced = displaced;
            this.phaseTick = phaseTick;
        }
    }
}
