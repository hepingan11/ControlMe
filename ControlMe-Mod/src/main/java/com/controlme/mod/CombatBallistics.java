package com.controlme.mod;

import net.minecraft.client.multiplayer.ClientLevel;
import net.minecraft.client.player.LocalPlayer;
import net.minecraft.core.BlockPos;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.LivingEntity;
import net.minecraft.world.level.ClipContext;
import net.minecraft.world.phys.AABB;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

final class CombatBallistics {
    static final double BOW_SPEED = 3;
    static final double CROSSBOW_SPEED = 3.15;
    private static final double DRAG = 0.99;
    private static final double GRAVITY = 0.05;
    private static final int MAX_FLIGHT_TICKS = 8;

    private CombatBallistics() {}

    static Vec3 aim(ClientLevel level, LocalPlayer player, LivingEntity target, double speed) {
        Vec3 origin = player.getEyePosition().add(0, -0.1, 0);
        Vec3 center = target.getBoundingBox().getCenter();
        Vec3 motion = target.position().subtract(new Vec3(target.xo, target.yo, target.zo));
        if (motion.lengthSqr() > 1) motion = Vec3.ZERO;
        Vec3 inherited = player.getDeltaMovement().multiply(1, player.onGround() ? 0 : 1, 1);
        double travelTime = origin.distanceTo(center) / speed;
        for (int iteration = 0; iteration < 3; iteration++) {
            Vec3 delta = center.add(motion.scale(travelTime)).subtract(origin);
            delta = delta.subtract(inherited.scale(travelTime)).add(0, GRAVITY * travelTime * Math.max(0, travelTime - 1) / 2, 0);
            travelTime = delta.length() / speed;
        }
        Vec3 aim = center.add(motion.scale(travelTime)).subtract(inherited.scale(travelTime))
            .add(0, 0.1 + GRAVITY * travelTime * Math.max(0, travelTime - 1) / 2, 0);
        Vec3 velocity = aim.subtract(player.getEyePosition()).normalize().scale(speed).add(inherited);
        Vec3 from = origin;
        for (int tick = 0; tick < MAX_FLIGHT_TICKS; tick++) {
            Vec3 to = from.add(velocity);
            if (!level.isLoaded(BlockPos.containing(to))) return null;
            Vec3 start = from;
            var block = level.clip(new ClipContext(start, to, ClipContext.Block.COLLIDER, ClipContext.Fluid.ANY, player));
            Vec3 end = block.getType() == HitResult.Type.MISS ? to : block.getLocation();
            double spread = 0.3 + 0.03 * origin.distanceTo(end);
            if (!level.getEntities(player, new AABB(start, end).inflate(spread), entity -> entity != target
                    && entity.isPickable() && !entity.isSpectator() && intersects(entity, start, end, spread)).isEmpty()) return null;
            AABB predicted = target.getBoundingBox().move(motion.scale(tick + 0.5));
            if (predicted.contains(from) || predicted.clip(from, end).isPresent()) return aim;
            if (block.getType() != HitResult.Type.MISS) return null;
            from = to;
            velocity = velocity.scale(DRAG).add(0, -GRAVITY, 0);
        }
        return null;
    }

    private static boolean intersects(Entity entity, Vec3 from, Vec3 to, double margin) {
        AABB bounds = entity.getBoundingBox().inflate(margin);
        return bounds.contains(from) || bounds.clip(from, to).isPresent();
    }
}
