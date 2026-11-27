package com.controlme.mod;

import net.minecraft.client.Minecraft;
import net.minecraft.client.gui.screens.Screen;

final class ClientScreen {
    private ClientScreen() {}

    static Screen current(Minecraft client) {
        return client.gui.screen();
    }
}
