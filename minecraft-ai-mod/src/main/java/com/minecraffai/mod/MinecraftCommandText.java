package com.minecraffai.mod;

import java.util.Locale;

/** Single-command framing. The Node backend owns the configurable allowlist. */
public final class MinecraftCommandText {
    private MinecraftCommandText() {}

    public static String normalize(String raw) {
        if (raw == null || raw.trim().isEmpty()) throw new IllegalArgumentException("指令不能为空");
        if (raw.length() > 256) throw new IllegalArgumentException("指令不能超过 256 个字符");
        for (int index = 0; index < raw.length(); index++) {
            char value = raw.charAt(index);
            if (Character.isISOControl(value) || value == '\u2028' || value == '\u2029') {
                throw new IllegalArgumentException("指令必须为单行，不能包含控制字符");
            }
        }
        String command = raw.trim();
        int boundary = command.indexOf(' ');
        String head = (boundary < 0 ? command : command.substring(0, boundary)).toLowerCase(Locale.ROOT);
        if (!head.matches("/[a-z0-9_][a-z0-9_.:-]{0,63}")) throw new IllegalArgumentException("指令必须以 /指令名 开头，参数使用空格分隔");
        return head + (boundary < 0 ? "" : command.substring(boundary));
    }
}
