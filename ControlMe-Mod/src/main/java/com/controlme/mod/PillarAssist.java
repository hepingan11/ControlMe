package com.controlme.mod;

import net.minecraft.core.BlockPos;
import net.minecraft.world.level.block.state.BlockState;
import java.util.ArrayDeque;
import java.util.List;
import java.util.Map;

final class PillarAssist {
    static final int MAX_HEIGHT = 4;
    static final long STEP_TIMEOUT_MS = 5_000;
    static final long ACTION_TIMEOUT_MS = 90_000;
    static final List<String> MATERIALS = List.of("minecraft:netherrack", "minecraft:dirt", "minecraft:coarse_dirt",
        "minecraft:cobblestone", "minecraft:cobbled_deepslate");

    static String selectMaterial(Map<String, Integer> inventory, int height, String reservedItem) {
        for (String material : MATERIALS) {
            if (inventory.getOrDefault(material, 0) >= height + (material.equals(reservedItem) ? 1 : 0)) return material;
        }
        return null;
    }

    enum Phase { READY, JUMPING, LANDED, WORK, REMOVE, DESCEND }

    record Placed(BlockPos position, BlockState state) {}

    final BlockPos base;
    final int height;
    final String material;
    final ArrayDeque<Placed> placed = new ArrayDeque<>();
    Phase phase = Phase.READY;
    long phaseAt;
    boolean targetChanged;
    boolean removing;
    BlockPos pending;
    String terminalState;
    String terminalMessage;
    long cleanupStartedAt;

    PillarAssist(BlockPos base, int height, String material) {
        this.base = base;
        this.height = height;
        this.material = material;
    }

    void phase(Phase next, long now) {
        phase = next;
        phaseAt = now;
    }

    BlockPos nextBlock() { return base.above(placed.size()); }
    boolean cleaning() { return terminalState != null; }
}
