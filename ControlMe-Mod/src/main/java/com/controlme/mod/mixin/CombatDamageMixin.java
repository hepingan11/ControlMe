package com.controlme.mod.mixin;

import com.controlme.mod.ControlMeClient;
import net.minecraft.client.Minecraft;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.network.protocol.game.ClientboundDamageEventPacket;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

@Mixin(ClientPacketListener.class)
abstract class CombatDamageMixin {
    @Inject(method = "handleDamageEvent", at = @At("TAIL"))
    private void onDamage(ClientboundDamageEventPacket packet, CallbackInfo callback) {
        Minecraft game = Minecraft.getInstance();
        if (game.player != null && game.level != null && game.player.getId() == packet.entityId()
                && game.getConnection() == (Object) this) {
            ControlMeClient.onCombatDamage(game.player, packet.getSource(game.level).getEntity());
        }
    }
}
