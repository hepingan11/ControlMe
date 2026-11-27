package com.controlme.mod.mixin;

import com.controlme.mod.ControlMeClient;
import net.minecraft.client.player.KeyboardInput;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;

@Mixin(KeyboardInput.class)
abstract class CombatSprintInputMixin {
    @ModifyArg(method = "tick", at = @At(value = "INVOKE",
        target = "Lnet/minecraft/world/entity/player/Input;<init>(ZZZZZZZ)V"), index = 6)
    private boolean requestCombatSprint(boolean manualSprint) {
        return manualSprint || ControlMeClient.requestsCombatSprint();
    }
}
