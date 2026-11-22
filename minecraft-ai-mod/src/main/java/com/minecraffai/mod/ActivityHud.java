package com.minecraffai.mod;

import net.minecraft.client.gui.Font;
import net.minecraft.client.gui.GuiGraphicsExtractor;
import net.minecraft.network.chat.Component;
import net.minecraft.core.BlockPos;

final class ActivityHud {
    record Status(String activity, boolean waiting, BlockPos destination) {
        Status(String activity, boolean waiting) { this(activity, waiting, null); }
    }

    private static final String TEXT_KEY = "hud.minecraft_ai.";
    private static final int WIDTH = 176;
    private static final int HEIGHT = 32;

    private ActivityHud() {}

    static void render(GuiGraphicsExtractor graphics, Font font, Status status) {
        BlockPos destination = status == null ? null : status.destination();
        String coordinates = destination == null ? null
            : Component.translatable(TEXT_KEY + "destination", destination.getX(), destination.getY(), destination.getZ()).getString();
        int width = Math.min(coordinates == null ? WIDTH : Math.max(WIDTH, font.width(coordinates) + 27), graphics.guiWidth() - 16);
        if (status == null || width < 72 || graphics.guiHeight() < 80) return;

        int left = (graphics.guiWidth() - width) / 2;
        int top = 28;
        int right = left + width;
        int bottom = top + HEIGHT + (coordinates == null ? 0 : 12);
        int accent = status.waiting() ? 0xFFF2BA64 : 0xFF7CE8B2;
        graphics.fill(left + 1, top + 2, right + 1, bottom + 2, 0x52000000);
        graphics.fill(left, top + 1, right, bottom - 1, 0xED152019);
        graphics.fill(left + 1, top, right - 1, top + 1, 0xFF34423B);
        graphics.fill(left + 1, bottom - 1, right - 1, bottom, 0xFF34423B);
        graphics.fill(left, top + 4, left + 2, bottom - 4, accent);
        graphics.fill(left + 9, top + 9, left + 13, top + 13, accent);

        int textX = left + 19;
        int textWidth = width - 27;
        var title = Component.translatable(TEXT_KEY + (status.waiting() ? "waiting" : "controlling"));
        graphics.text(font, fit(font, title.getString(), textWidth), textX, top + 6, 0xFFF2FBF6, false);
        graphics.text(font, fit(font, Component.translatable(TEXT_KEY + status.activity()).getString(), textWidth),
            textX, top + 18, 0xFFB2C4BA, false);
        if (coordinates != null) graphics.text(font, fit(font, coordinates, textWidth), textX, top + 30, accent, false);
    }

    private static String fit(Font font, String text, int width) {
        if (font.width(text) <= width) return text;
        return font.plainSubstrByWidth(text, width - font.width("...")) + "...";
    }
}
