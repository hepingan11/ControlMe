package com.controlme.mod;

import net.minecraft.core.BlockPos;
import java.util.List;
import java.util.Map;

public final class OreRouteTest {
    public static void main(String[] args) {
        var start = new BlockPos(0, 64, 0);
        var below = start.below();
        var detour = start.east();
        var destination = below.south();
        var ore = destination.south();
        var graph = Map.of(
            start, List.of(new OreRoute.Step(below, List.of(below), 1), new OreRoute.Step(detour, List.of(), 1)),
            below, List.of(new OreRoute.Step(destination, List.of(), 1)),
            detour, List.of(new OreRoute.Step(destination, List.of(), Math.sqrt(3)))
        );
        var terrain = new OreRoute.Terrain() {
            public List<OreRoute.Step> steps(BlockPos from) { return graph.getOrDefault(from, List.of()); }
            public BlockPos mineable(BlockPos from) { return destination.equals(from) ? ore : null; }
        };
        var direct = OreRoute.find(terrain, start, List.of(ore), 1, Long.MAX_VALUE).plan();
        if (!direct.first().landing().equals(below) || direct.distance() != 2) {
            throw new AssertionError("shorter route must win even when it digs a floor block");
        }
        var walking = OreRoute.find(terrain, start, List.of(ore), 0, Long.MAX_VALUE).plan();
        if (!walking.first().landing().equals(detour)) throw new AssertionError("the cut budget must be respected");
        var expired = OreRoute.find(terrain, start, List.of(ore), 1, System.nanoTime());
        if (!expired.exhausted() || expired.plan() != null) throw new AssertionError("expired search must not return an unconfirmed path");
        System.out.println("3 direct mining route scenarios passed");
    }
}
