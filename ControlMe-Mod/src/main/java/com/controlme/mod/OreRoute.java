package com.controlme.mod;

import net.minecraft.core.BlockPos;

import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;

/** A* over safe mining moves, with distance as the cost and excavation as a budget. */
final class OreRoute {
    interface Terrain {
        List<Step> steps(BlockPos from);
        BlockPos mineable(BlockPos from);
    }

    record Step(BlockPos landing, List<BlockPos> blocks, double distance) {}
    record Plan(BlockPos target, Step first, double distance) {}
    record Search(Plan plan, boolean exhausted) {}
    private record Key(BlockPos position, int cuts) {}
    private record Node(Key key, double distance, double score, Step first) {}

    static Search find(Terrain terrain, BlockPos start, List<BlockPos> targets, int maxCuts, long deadline) {
        var queue = new PriorityQueue<Node>(Comparator.comparingDouble(Node::score)
            .thenComparingInt(node -> node.key.cuts).thenComparingDouble(node -> -node.distance));
        Map<Key, Double> distances = new HashMap<>();
        var origin = new Key(start, 0);
        distances.put(origin, 0.0);
        queue.add(new Node(origin, 0, remaining(start, targets), null));
        int visited = 0;
        while (!queue.isEmpty()) {
            if (visited >= 4096 || System.nanoTime() - deadline >= 0) return new Search(null, true);
            var node = queue.remove();
            if (node.distance > distances.get(node.key)) continue;
            visited++;
            BlockPos target = terrain.mineable(node.key.position);
            if (target != null) return new Search(new Plan(target, node.first, node.distance), false);
            for (var step : terrain.steps(node.key.position)) {
                var key = new Key(step.landing, node.key.cuts + step.blocks.size());
                if (key.cuts > maxCuts) continue;
                double distance = node.distance + step.distance;
                if (distance >= distances.getOrDefault(key, Double.POSITIVE_INFINITY)) continue;
                distances.put(key, distance);
                queue.add(new Node(key, distance, distance + remaining(key.position, targets), node.first == null ? step : node.first));
            }
        }
        return new Search(null, false);
    }

    private static double remaining(BlockPos position, List<BlockPos> targets) {
        double best = Double.POSITIVE_INFINITY;
        for (var target : targets) best = Math.min(best, Math.sqrt(position.distSqr(target)));
        return Math.max(0, best - 2);
    }
}
