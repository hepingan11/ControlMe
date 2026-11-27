package com.controlme.mod.mixin;

import com.controlme.mod.ControlMeClient;
import com.mojang.authlib.GameProfile;
import net.minecraft.client.multiplayer.chat.ChatListener;
import net.minecraft.network.chat.ChatType;
import net.minecraft.network.chat.Component;
import net.minecraft.network.chat.PlayerChatMessage;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfoReturnable;

import java.time.Instant;

@Mixin(ChatListener.class)
abstract class DuelChatMixin {
    @Inject(method = "showMessageToPlayer", at = @At("RETURN"))
    private void acceptDuelChat(ChatType.Bound type, PlayerChatMessage message, Component display,
            GameProfile sender, boolean secureOnly, Instant received, CallbackInfoReturnable<Boolean> result) {
        boolean privateMessage = type.chatType().is(ChatType.MSG_COMMAND_INCOMING);
        if (result.getReturnValueZ() && (privateMessage || type.chatType().is(ChatType.CHAT))
                && message.filterMask().isEmpty() && message.sender().equals(sender.id())) {
            ControlMeClient.onDuelChat(sender.id(), sender.name(), message.signedContent(), privateMessage);
        }
    }
}
