package com.minecraffai.mod;

public final class MinecraftCommandTextTest {
    private static void rejects(String value) {
        try { MinecraftCommandText.normalize(value); }
        catch (IllegalArgumentException expected) { return; }
        throw new AssertionError("Expected rejection: " + value);
    }

    public static void main(String[] args) {
        if (!MinecraftCommandText.normalize(" /TPA  任意玩家 ; /op 不解析为新指令 ").equals("/tpa  任意玩家 ; /op 不解析为新指令")) throw new AssertionError("Parameters changed");
        if (!MinecraftCommandText.normalize("/minecraft:tp ~ ~1 ~").equals("/minecraft:tp ~ ~1 ~")) throw new AssertionError("Namespace lost");
        for (String value : new String[] { null, "", "tpa Alex", "//tpa Alex", "/tpa\n/op Alex", "/tpa Alex\r", "/tpa\tAlex", "/tpa\u0000Alex", "/tpa\u2028Alex", "/tpa;op Alex", "/tpa" + "x".repeat(65), "/say " + "x".repeat(252) }) rejects(value);
        if (MinecraftCommandText.normalize("/say " + "x".repeat(251)).length() != 256) throw new AssertionError("Boundary rejected");
        System.out.println("PASS Minecraft command framing, literal parameters and boundary validation");
    }
}
