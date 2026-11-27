package com.controlme.mod;

import net.minecraft.client.player.LocalPlayer;
import net.minecraft.world.InteractionHand;

final class PlayerSwing {
    private PlayerSwing() {}

    static void attack(LocalPlayer player) {
        player.swing(InteractionHand.MAIN_HAND, player.getMainHandItem().getAttackAnimation(), false);
    }

    static void interact(LocalPlayer player) {
        player.swing(InteractionHand.MAIN_HAND, player.getMainHandItem().getInteractAnimation(), false);
    }
}
