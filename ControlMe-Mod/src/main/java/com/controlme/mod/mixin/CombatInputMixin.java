package com.controlme.mod.mixin;

import com.controlme.mod.ControlMeClient;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.MultiPlayerGameMode;
import net.minecraft.world.entity.player.Player;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.Redirect;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(Minecraft.class)
abstract class CombatInputMixin {
    @Inject(method = "tick", at = @At("HEAD"))
    private void tickSurvival(CallbackInfo callback) {
        ControlMeClient.onGameTick();
    }

    @Redirect(method = "handleKeybinds", at = @At(value = "INVOKE",
        target = "Lnet/minecraft/client/multiplayer/MultiPlayerGameMode;releaseUsingItem(Lnet/minecraft/world/entity/player/Player;)V"))
    private void releaseManualUse(MultiPlayerGameMode gameMode, Player player) {
        if (!ControlMeClient.ownsAutomatedItemUse()) gameMode.releaseUsingItem(player);
    }
}
