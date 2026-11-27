package com.controlme.mod.mixin;

import com.controlme.mod.ControlMeClient;
import net.minecraft.client.gui.screens.ChatScreen;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.ModifyArg;

@Mixin(ChatScreen.class)
abstract class DuelOutgoingChatMixin {
    @ModifyArg(method = "handleChatInput", at = @At(value = "INVOKE",
        target = "Lnet/minecraft/client/multiplayer/ClientPacketListener;sendChat(Ljava/lang/String;)V"))
    private String recordOutgoingChat(String message) {
        ControlMeClient.onOutgoingDuelChat(message);
        return message;
    }
}
