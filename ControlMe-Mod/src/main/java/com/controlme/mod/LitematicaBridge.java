package com.controlme.mod;

import com.google.gson.JsonArray;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonPrimitive;
import net.fabricmc.loader.api.FabricLoader;
import net.minecraft.core.BlockPos;

import java.nio.file.Path;
import java.util.Collection;

final class LitematicaBridge {
    private LitematicaBridge() {}

    static boolean isLoaded() {
        return FabricLoader.getInstance().isModLoaded("litematica");
    }

    static JsonObject placements(String dimension) {
        try {
            Class<?> dataManager = Class.forName("fi.dy.masa.litematica.data.DataManager");
            Object manager = dataManager.getMethod("getSchematicPlacementManager").invoke(null);
            Object selected = read(manager, "getSelectedSchematicPlacement");
            Collection<?> placements = (Collection<?>) read(manager, "getAllSchematicsPlacements");
            Path schematics = FabricLoader.getInstance().getGameDir().resolve("schematics").toAbsolutePath().normalize();

            JsonArray entries = new JsonArray();
            for (Object placement : placements) {
                entries.add(placementJson(placement, schematics));
            }

            JsonObject response = new JsonObject();
            response.addProperty("ok", true);
            response.addProperty("dimension", dimension);
            response.add("selectedId", selected == null ? JsonNull.INSTANCE : new JsonPrimitive(read(selected, "getHashId").toString()));
            response.add("placements", entries);
            return response;
        } catch (ReflectiveOperationException | LinkageError | ClassCastException error) {
            throw new IllegalStateException("当前 Litematica 版本的放置管理器读取失败", error);
        }
    }

    private static JsonObject placementJson(Object placement, Path schematics) throws ReflectiveOperationException {
        Path file = (Path) read(placement, "getSchematicFile");
        JsonObject entry = placementTransform(placement, "origin", "getOrigin");
        entry.addProperty("id", read(placement, "getHashId").toString());
        entry.add("fileName", file == null ? JsonNull.INSTANCE : new JsonPrimitive(file.getFileName().toString()));
        Path fullPath = file == null ? null : file.toAbsolutePath().normalize();
        if (fullPath != null && fullPath.startsWith(schematics) && !fullPath.equals(schematics)) {
            entry.addProperty("schematicPath", schematics.relativize(fullPath).toString().replace('\\', '/'));
        }

        JsonArray subRegions = new JsonArray();
        for (Object subRegion : (Collection<?>) read(placement, "getAllSubRegionsPlacements")) {
            subRegions.add(placementTransform(subRegion, "relativePosition", "getPos"));
        }
        entry.add("subRegions", subRegions);
        return entry;
    }

    private static JsonObject placementTransform(Object placement, String positionKey, String positionGetter)
            throws ReflectiveOperationException {
        BlockPos pos = (BlockPos) read(placement, positionGetter);
        JsonObject position = new JsonObject();
        position.addProperty("x", pos.getX());
        position.addProperty("y", pos.getY());
        position.addProperty("z", pos.getZ());

        JsonObject entry = new JsonObject();
        entry.addProperty("name", (String) read(placement, "getName"));
        entry.add(positionKey, position);
        entry.addProperty("rotation", ((Enum<?>) read(placement, "getRotation")).name());
        entry.addProperty("mirror", ((Enum<?>) read(placement, "getMirror")).name());
        entry.addProperty("enabled", (Boolean) read(placement, "isEnabled"));
        entry.addProperty("renderingEnabled", (Boolean) read(placement, "isRenderingEnabled"));
        return entry;
    }

    private static Object read(Object target, String method) throws ReflectiveOperationException {
        return target.getClass().getMethod(method).invoke(target);
    }
}
