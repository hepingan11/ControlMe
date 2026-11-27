package com.controlme.mod;

import java.util.ArrayList;
import java.util.Collections;
import java.util.Comparator;
import java.util.HashMap;
import java.util.List;
import java.util.Map;
import java.util.PriorityQueue;
import java.util.Set;
import java.util.HashSet;
import java.util.function.Consumer;
import java.util.function.Predicate;

/** Bounded ground navigation. Minecraft collision/hazard checks belong to Terrain. */
public final class FollowPathfinder {
    public static final double MAX_RISE = 1.0;
    public static final double MAX_DROP = 4.0; // Exclusive: a four-block fall is not permitted.
    public static final double EPSILON = 0.0001;
    public static final int SEARCH_RADIUS = 12;
    public static final int MAX_VISITED = 512;

    public record Point(int x, double y, int z) {
        public double centerX() { return x + 0.5; }
        public double centerZ() { return z + 0.5; }
    }

    public interface Terrain {
        List<Double> standingHeights(int x, int z, double minY, double maxY);
        boolean canTraverse(Point from, Point to);
        /**
         * Checks a diagonal step without allowing the player to squeeze through
         * the corner of two blocked cells. Implementations may override this
         * when they have more accurate collision information.
         */
        default boolean canTraverseDiagonal(Point from, Point to) {
            if (from.x() == to.x() || from.z() == to.z()) return canTraverse(from, to);
            Point sideX = new Point(to.x(), from.y(), from.z());
            Point sideZ = new Point(from.x(), from.y(), to.z());
            return canTraverse(from, sideX)
                && canTraverse(from, sideZ)
                && canTraverse(sideX, to)
                && canTraverse(sideZ, to)
                && canTraverse(from, to);
        }
        default boolean allowHeightChange(double fromY, double toY) {
            return FollowPathfinder.allowedHeightChange(fromY, toY);
        }
        default double maxDrop() { return MAX_DROP; }
    }

    public record Route(List<Point> steps, boolean reachesTarget, int visited) {}
    public record Quotes(Map<Point, Double> ticks, boolean budgetExhausted) {}
    private record Entry(Point point, double cost, double score) {}
    private static final int[][] DIRECTIONS = {
        {1, 0}, {1, 1}, {0, 1}, {-1, 1},
        {-1, 0}, {-1, -1}, {0, -1}, {1, -1},
    };

    static double stepTicks(Point from, Point to) {
        double rise = to.y - from.y;
        return 5 * Math.hypot(to.x - from.x, to.z - from.z)
            + (rise > 0.6 ? 6 : 0) + (rise < -0.6 ? 3 + 3 * -rise : 0);
    }

    private static void neighbors(Terrain terrain, Point start, Point current, Consumer<Point> visit) {
        for (int[] direction : DIRECTIONS) {
            int x = current.x + direction[0], z = current.z + direction[1];
            if (Math.abs(x - start.x) > SEARCH_RADIUS || Math.abs(z - start.z) > SEARCH_RADIUS) continue;
            for (double height : terrain.standingHeights(x, z, current.y - terrain.maxDrop(), current.y + MAX_RISE)) {
                if (!terrain.allowHeightChange(current.y, height)) continue;
                Point next = new Point(x, height, z);
                boolean diagonal = direction[0] != 0 && direction[1] != 0;
                if (diagonal ? terrain.canTraverseDiagonal(current, next) : terrain.canTraverse(current, next)) visit.accept(next);
            }
        }
    }

    public static Quotes quote(Terrain terrain, Point start, Set<Point> targets, long deadlineNanos) {
        PriorityQueue<Entry> open = new PriorityQueue<>(Comparator.comparingDouble(Entry::cost));
        Map<Point, Double> costs = new HashMap<>();
        Map<Point, Double> quotes = new HashMap<>();
        Set<Point> remaining = new HashSet<>(targets);
        costs.put(start, 0.0);
        open.add(new Entry(start, 0, 0));
        int visited = 0;
        while (!remaining.isEmpty() && !open.isEmpty()) {
            if (visited >= MAX_VISITED || System.nanoTime() - deadlineNanos >= 0) return new Quotes(Map.copyOf(quotes), true);
            Entry entry = open.poll();
            if (entry.cost > costs.getOrDefault(entry.point, Double.POSITIVE_INFINITY) + EPSILON) continue;
            visited++;
            if (remaining.remove(entry.point)) quotes.put(entry.point, entry.cost);
            if (remaining.isEmpty()) break;
            neighbors(terrain, start, entry.point, next -> {
                double cost = entry.cost + stepTicks(entry.point, next);
                if (cost + EPSILON >= costs.getOrDefault(next, Double.POSITIVE_INFINITY)) return;
                costs.put(next, cost);
                open.add(new Entry(next, cost, cost));
            });
        }
        return new Quotes(Map.copyOf(quotes), false);
    }

    public static boolean allowedHeightChange(double fromY, double toY) {
        double rise = toY - fromY;
        return Double.isFinite(rise) && rise <= MAX_RISE + EPSILON && rise > -MAX_DROP + EPSILON;
    }

    public static boolean withinFollowDistance(double x, double y, double z, double targetX, double targetY, double targetZ, double distance) {
        return Math.hypot(x - targetX, z - targetZ) <= distance && Math.abs(y - targetY) <= 1.0;
    }

    private static double remaining(Point point, double x, double y, double z, double distance) {
        return Math.max(0, Math.hypot(point.centerX() - x, point.centerZ() - z) - distance)
            + Math.max(0, Math.abs(point.y - y) - 1.0) * 0.5;
    }

    public static Route find(Terrain terrain, Point start, double targetX, double targetY, double targetZ, double followDistance) {
        return find(terrain, start, targetX, targetY, targetZ, followDistance,
            point -> withinFollowDistance(point.centerX(), point.y, point.centerZ(), targetX, targetY, targetZ, followDistance));
    }

    static Route find(Terrain terrain, Point start, double targetX, double targetY, double targetZ, double approachDistance, Predicate<Point> canStop) {
        PriorityQueue<Entry> open = new PriorityQueue<>(Comparator.comparingDouble(Entry::score).thenComparingDouble(Entry::cost));
        Map<Point, Double> costs = new HashMap<>();
        Map<Point, Point> previous = new HashMap<>();
        double initialRemaining = remaining(start, targetX, targetY, targetZ, approachDistance);
        open.add(new Entry(start, 0, initialRemaining));
        costs.put(start, 0.0);
        Point best = start;
        double bestRemaining = initialRemaining;
        int visited = 0;
        boolean reached = false;
        while (!open.isEmpty() && visited < MAX_VISITED) {
            Entry entry = open.poll();
            if (entry.cost > costs.getOrDefault(entry.point, Double.POSITIVE_INFINITY) + EPSILON) continue;
            Point current = entry.point;
            visited++;
            double left = remaining(current, targetX, targetY, targetZ, approachDistance);
            if (left < bestRemaining - EPSILON) { best = current; bestRemaining = left; }
            if (canStop.test(current)) {
                best = current; reached = true; break;
            }
            neighbors(terrain, start, current, next -> {
                double cost = entry.cost + stepTicks(current, next);
                if (cost + EPSILON >= costs.getOrDefault(next, Double.POSITIVE_INFINITY)) return;
                costs.put(next, cost);
                previous.put(next, current);
                double heuristic = 5 * Math.max(0, Math.hypot(next.centerX() - targetX, next.centerZ() - targetZ) - approachDistance);
                open.add(new Entry(next, cost, cost + heuristic));
            });
        }
        List<Point> steps = new ArrayList<>();
        for (Point point = best; !point.equals(start); point = previous.get(point)) steps.add(point);
        Collections.reverse(steps);
        return new Route(List.copyOf(steps), reached, visited);
    }
}
