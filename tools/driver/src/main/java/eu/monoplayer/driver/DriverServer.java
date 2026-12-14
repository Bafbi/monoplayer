package eu.monoplayer.driver;

import com.google.gson.JsonArray;
import com.google.gson.JsonElement;
import com.google.gson.JsonNull;
import com.google.gson.JsonObject;
import com.google.gson.JsonParser;
import com.mojang.blaze3d.pipeline.RenderTarget;
import net.minecraft.client.CameraType;
import net.minecraft.client.Minecraft;
import net.minecraft.client.Screenshot;
import net.minecraft.client.multiplayer.ClientPacketListener;
import net.minecraft.client.multiplayer.PlayerInfo;
import net.minecraft.client.player.AbstractClientPlayer;
import net.minecraft.client.gui.components.AbstractButton;
import net.minecraft.client.gui.components.AbstractWidget;
import net.minecraft.client.gui.screens.ConnectScreen;
import net.minecraft.client.gui.screens.DisconnectedScreen;
import net.minecraft.client.gui.screens.ErrorScreen;
import net.minecraft.client.gui.screens.PauseScreen;
import net.minecraft.client.gui.screens.Screen;
import net.minecraft.client.input.MouseButtonEvent;
import net.minecraft.client.input.MouseButtonInfo;
import net.minecraft.client.gui.components.events.ContainerEventHandler;
import net.minecraft.client.gui.components.events.GuiEventListener;
import net.minecraft.core.BlockPos;
import net.minecraft.core.registries.BuiltInRegistries;
import net.minecraft.network.RegistryFriendlyByteBuf;
import net.minecraft.network.chat.Component;
import net.minecraft.network.protocol.game.ClientboundPlayerInfoUpdatePacket;
import net.minecraft.world.InteractionHand;
import net.minecraft.world.entity.Entity;
import net.minecraft.world.entity.player.PlayerSkin;
import net.minecraft.world.item.ItemStack;
import net.minecraft.world.level.block.state.BlockState;
import net.minecraft.world.phys.BlockHitResult;
import net.minecraft.world.phys.EntityHitResult;
import net.minecraft.world.phys.HitResult;
import net.minecraft.world.phys.Vec3;

import com.mojang.authlib.GameProfile;
import com.mojang.authlib.properties.Property;
import io.netty.buffer.Unpooled;

import java.io.BufferedReader;
import java.io.BufferedWriter;
import java.io.File;
import java.io.IOException;
import java.io.InputStreamReader;
import java.io.OutputStreamWriter;
import java.io.PrintWriter;
import java.net.InetAddress;
import java.net.InetSocketAddress;
import java.net.ServerSocket;
import java.net.Socket;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.StandardOpenOption;
import java.time.Instant;
import java.util.ArrayList;
import java.util.Comparator;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.Executors;
import java.util.concurrent.Future;
import java.util.concurrent.ScheduledExecutorService;
import java.util.concurrent.TimeUnit;
import java.util.concurrent.atomic.AtomicBoolean;

/**
 * Loopback JSON driver for the driver lane. This is test instrumentation: it reads
 * client state and invokes the same vanilla interaction calls the input path
 * uses. It never touches the network stack.
 */
public final class DriverServer {
    private static final int TIMEOUT_SECONDS = 10;
    // The entities op reads this far around the player it controls unless the
    // caller names a radius, and reports no more rows than this however large the
    // radius is, so one answer stays a payload a caller can read.
    private static final double DEFAULT_ENTITY_RADIUS = 64.0;
    private static final int MAX_ENTITY_ROWS = 1000;

    // --- the observation recorder (#1212) ---
    // The owner's own words: "having it on observation mode where it's not for controlling but
    // debugging, and I could send observation log when I do my testing to review with the service
    // log". So the recorder reads the game and writes a file. It presses nothing, it takes no
    // argument but an interval, and nothing arms it but a caller.

    // The mod owns the path, under the instance's own directory the way screenshot writes, so a
    // loopback client never chooses where this process puts bytes. One name, because the tool and
    // the page both name the file.
    private static final String OBSERVATION_FILE = "monoplayer-observation.jsonl";
    // One sample per second reads a human's session at a size a person can scan, and it is what a
    // caller who names no interval gets.
    private static final long DEFAULT_WATCH_INTERVAL_MS = 1000L;
    // A sample is one read of the client's own state, so an interval under a client tick buys
    // nothing: a caller that asks for one is refused rather than silently given another.
    private static final long MIN_WATCH_INTERVAL_MS = 50L;
    // One record is about 600 bytes, so an hour at the default interval is about 2 MiB: an order
    // below the journal's own shard cap, and this cap buys about 30 hours. A human who forgets to
    // disarm must not fill the instance's disk.
    private static final long MAX_OBSERVATION_BYTES = 64L * 1024 * 1024;

    private final Minecraft mc = Minecraft.getInstance();
    private final ServerSocket server;
    private final ScheduledExecutorService scheduler = Executors.newScheduledThreadPool(1, r -> {
        Thread t = new Thread(r, "monoplayer-driver-timer");
        t.setDaemon(true);
        return t;
    });

    // The recorder's own thread, and not the timer above: a sample waits on the client thread, and
    // the timer must not wait behind one. A move keeps forward held until its own task runs, so a
    // sample scheduled ahead of it would hold a key a caller never asked to keep.
    private ScheduledExecutorService watchPool;
    private Future<?> watchTask;
    private BufferedWriter watchWriter;
    // One sample in flight. The client thread can be a frame behind, and a queue of samples taken
    // before it caught up would report a world that has already moved on.
    private final AtomicBoolean watchSampling = new AtomicBoolean(false);
    private File watchFile;
    private Long watchIntervalMs;
    private String watchStartedAt;
    private String watchStoppedAt;
    // Why the recorder disarmed itself, when a caller did not: the byte cap, or a write that threw.
    private String watchStopped;
    private int watchSamples;
    private String watchFirstT;
    private String watchLastT;

    public DriverServer(int port) throws IOException {
        this.server = new ServerSocket();
        this.server.setReuseAddress(true);
        this.server.bind(new InetSocketAddress(InetAddress.getLoopbackAddress(), port));
    }

    public void start() {
        Thread thread = new Thread(this::acceptLoop, "monoplayer-driver");
        thread.setDaemon(true);
        thread.start();
        System.out.println("[monoplayer-driver] listening on 127.0.0.1:" + server.getLocalPort());
    }

    private void acceptLoop() {
        while (!server.isClosed()) {
            try (Socket socket = server.accept()) {
                socket.setTcpNoDelay(true);
                handle(socket);
            } catch (IOException e) {
                if (!server.isClosed()) {
                    System.err.println("[monoplayer-driver] accept failed: " + e.getMessage());
                }
            }
        }
    }

    private void handle(Socket socket) throws IOException {
        BufferedReader in = new BufferedReader(new InputStreamReader(socket.getInputStream(), StandardCharsets.UTF_8));
        PrintWriter out = new PrintWriter(new OutputStreamWriter(socket.getOutputStream(), StandardCharsets.UTF_8), true);
        String line;
        while ((line = in.readLine()) != null) {
            JsonObject response;
            try {
                JsonObject request = JsonParser.parseString(line).getAsJsonObject();
                response = dispatch(request);
            } catch (Exception e) {
                response = error(e.getMessage() == null ? e.getClass().getSimpleName() : e.getMessage());
            }
            out.println(response);
        }
    }

    private JsonObject dispatch(JsonObject request) throws Exception {
        String expected = System.getProperty("gateb.driver.token");
        if (expected != null && !expected.isEmpty()) {
            String actual = request.has("token") ? request.get("token").getAsString() : "";
            if (!expected.equals(actual)) {
                return error("bad token");
            }
        }

        String op = request.has("op") ? request.get("op").getAsString() : "";
        switch (op) {
            case "status":
                return ok(mc.submit(this::status).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            case "screen":
                return ok(mc.submit(this::screenInfo).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            case "click": {
                String label = request.has("label") ? request.get("label").getAsString() : null;
                int index = request.has("index") ? request.get("index").getAsInt() : -1;
                JsonObject result = mc.submit(() -> clickButton(label, index))
                    .get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
                // Not found: tell the caller what was available instead.
                return pressAnswer("no button matched: " + (label == null ? "index " + index : label), result);
            }
            // #1198: press the widget a screen read reported, by the point it reported.
            // The picker's one pressable row is a button inside a scroll container, and
            // the user's own click is what presses it, so a coordinate is the whole
            // request: the screen already answered where every row is.
            case "clickAt": {
                // Both coordinates must arrive as numbers. A missing one arrives as a
                // JSON null, which has() accepts and getAsInt throws on.
                if (!isNumber(request, "x") || !isNumber(request, "y")) {
                    return error("clickAt needs x and y as numbers, the point a screen read reported");
                }
                int x = request.get("x").getAsInt();
                int y = request.get("y").getAsInt();
                JsonObject result = mc.submit(() -> clickAt(x, y))
                    .get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
                return pressAnswer("no widget took the click at (" + x + ", " + y + ")", result);
            }
            case "pause":
                return ok(mc.submit(() -> {
                    mc.gui.setScreen(new PauseScreen(true));
                    return screenInfo();
                }).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            case "move": {
                long ms = request.has("ms") ? request.get("ms").getAsLong() : 1000L;
                mc.execute(() -> mc.options.keyUp.setDown(true));
                scheduler.schedule(() -> mc.execute(() -> mc.options.keyUp.setDown(false)), ms, TimeUnit.MILLISECONDS);
                JsonObject result = new JsonObject();
                result.addProperty("movingMs", ms);
                return ok(result);
            }
            case "look": {
                float yaw = request.has("yaw") ? request.get("yaw").getAsFloat() : 0f;
                float pitch = request.has("pitch") ? request.get("pitch").getAsFloat() : 0f;
                mc.execute(() -> {
                    if (mc.player != null) {
                        mc.player.setYRot(yaw);
                        mc.player.setXRot(pitch);
                    }
                });
                JsonObject result = new JsonObject();
                result.addProperty("yaw", yaw);
                result.addProperty("pitch", pitch);
                return ok(result);
            }
            case "break": {
                long ms = request.has("ms") ? request.get("ms").getAsLong() : 1000L;
                return ok(breakBlock(request, ms).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            }
            case "place": {
                long ms = request.has("ms") ? request.get("ms").getAsLong() : 150L;
                return ok(placeBlock(request, ms).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            }
            // #1210: right-click the body under the crosshair, or the one `entities` names by
            // id. This is the frame a click on a server's PNJ produces, so it is the op that
            // makes "my click does nothing" answerable: the answer says which body was pressed
            // and where, and the front's own records say whether the frame went anywhere.
            case "interact": {
                // An absent id is the crosshair. A present one that is not a number is refused
                // here: Gson answers has() true for a JSON null, so a helper that forwarded a
                // missing argument would reach getAsInt and throw instead of saying what it wants.
                if (request.has("id") && !request.get("id").isJsonNull() && !isNumber(request, "id")) {
                    return error("interact takes id as the whole number entities reports, or no id at all for the entity under the crosshair");
                }
                Integer id = isNumber(request, "id") ? request.get("id").getAsInt() : null;
                JsonObject result = mc.submit(() -> interact(id)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS);
                return interactAnswer(result);
            }
            // #1212: arm, disarm, or read the passive observation recorder. It presses nothing and
            // writes one JSON record per sample, so it is an instrument and not a controller.
            case "watch": {
                String action = request.has("action") ? request.get("action").getAsString() : "status";
                return switch (action) {
                    case "start" -> ok(mc.submit(() -> watchStart(watchInterval(request)))
                        .get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
                    case "stop" -> ok(mc.submit(this::watchStop).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
                    case "status" -> ok(mc.submit(this::watchInfo).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
                    // Refused rather than read as status: a caller who mistyped the action would
                    // otherwise arm nothing and be told what it never asked for.
                    default -> error("watch takes action start, stop or status, got " + action);
                };
            }
            case "screenshot":
                return ok(takeScreenshot());
            // Research instrumentation (#99): what skin the client resolved for
            // the player it controls and for every entry it holds, the camera
            // mode a screenshot would be taken from, and the second-person view
            // switch itself.
            case "skin":
                return ok(mc.submit(this::skinInfo).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            // #675: what the client's own level holds, read on the client thread.
            // skin reads the tab list, which is a listing; this reads the world,
            // which is a body. Neither answers for the other.
            case "entities": {
                double radius = entityRadius(request);
                return ok(mc.submit(() -> entityInfo(radius)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            }
            case "perspective": {
                String mode = request.has("mode") ? request.get("mode").getAsString() : "third_back";
                return ok(mc.submit(() -> setPerspective(mode)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            }
            // Delivers one clientbound player_info frame the caller encoded, by
            // decoding it with the client's own codec and handing it to the
            // client's own packet listener. The client validates it exactly as
            // it validates a frame from a server, so what it renders afterwards
            // is evidence about the client and not about this mod.
            case "inject_player_info": {
                String hex = request.has("hex") ? request.get("hex").getAsString() : "";
                return ok(mc.submit(() -> injectPlayerInfo(hex)).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            }
            case "respawn":
                return ok(mc.submit(() -> {
                    JsonObject result = new JsonObject();
                    if (mc.player == null) {
                        result.addProperty("respawned", false);
                    } else {
                        mc.player.respawn();
                        result.addProperty("respawned", true);
                    }
                    return result;
                }).get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
            case "disconnect":
                mc.execute(() -> mc.disconnectFromWorld(Component.literal("monoplayer-driver")));
                return ok(new JsonObject());
            case "quit": {
                // Disarm first: quit stops the client and exits, and a buffered record would be a
                // sample the session lost.
                watchStop();
                JsonObject result = new JsonObject();
                result.addProperty("quitting", true);
                scheduler.schedule(() -> {
                    mc.execute(() -> mc.stop());
                    scheduler.schedule(() -> System.exit(0), 500, TimeUnit.MILLISECONDS);
                }, 100, TimeUnit.MILLISECONDS);
                return ok(result);
            }
            default:
                return error("unknown op: " + op);
        }
    }

    private JsonObject status() {
        JsonObject out = new JsonObject();
        // #1215: the two mouse buttons the client holds at this instant, read on the client thread
        // everything else in this payload is read on, from the same bindings the client's own attack
        // and use paths read. The mod already sets and reads mc.options.keyUp for move, so this is a
        // read of a surface it writes, and no second mixin and no new dependency.
        //
        // A sample is one moment per interval and not a click, so this narrows the recorder's blind
        // spot and does not close it: a tap shorter than the interval still falls between two
        // records, an absent press here is not an absent press, and two presses inside one interval
        // read as one held button or as none. An event-driven recorder (Minecraft.startAttack /
        // startUseItem, or MouseHandler.onButton) is the only design that sees every press, and it
        // needs a second mixin: tools/driver/README.md's Safety section and docs/testing-ladder.md
        // both fence that, so it is its own decision and not a field.
        //
        // First in the payload, so no branch can drop them: a record on a pause screen and a record
        // from a client that never joined a world are the samples that explain the most.
        out.addProperty("attackDown", mc.options.keyAttack.isDown());
        out.addProperty("useDown", mc.options.keyUse.isDown());
        Screen current = mc.gui.screen();
        out.addProperty("screen", current == null ? "none" : current.getClass().getName());
        out.addProperty("screenTitle", current == null ? null : current.getTitle().getString());
        out.addProperty("screenNarration", current == null ? null : current.getNarrationMessage().getString());
        out.addProperty("level", mc.level != null);
        out.addProperty("player", mc.player != null);
        out.addProperty("connected",
            mc.getConnection() != null && mc.getConnection().getConnection() != null
                && mc.getConnection().getConnection().isConnected());
        // Which server this client actually joined. A lane that asks for one
        // endpoint and measures another is measuring nothing, so the parity
        // runner refuses a run whose client reports a different address.
        out.addProperty("server", remoteAddress());
        out.addProperty("fps", mc.getFps());

        if (mc.player != null) {
            out.addProperty("name", mc.player.getName().getString());
            out.addProperty("health", mc.player.getHealth());
            // #1212: the hunger bar the player sees. A click that eats a held item reads as a
            // click that did nothing without it.
            out.addProperty("food", mc.player.getFoodData().getFoodLevel());
            out.addProperty("yaw", mc.player.getYRot());
            out.addProperty("pitch", mc.player.getXRot());
            out.addProperty("selectedSlot", mc.player.getInventory().getSelectedSlot());
            JsonObject pos = new JsonObject();
            pos.addProperty("x", mc.player.getX());
            pos.addProperty("y", mc.player.getY());
            pos.addProperty("z", mc.player.getZ());
            out.add("pos", pos);
            ItemStack held = mc.player.getInventory().getSelectedItem();
            out.addProperty("held", held.isEmpty() ? "empty" : held.getItem().toString());
        }
        if (mc.level != null) {
            out.addProperty("dimension", mc.level.dimension().toString());
            out.addProperty("loadedChunks", mc.level.getChunkSource().getLoadedChunksCount());
        }
        if (mc.levelRenderer != null) {
            out.addProperty("renderedSections", mc.levelRenderer.visibleSections().size());
        }
        // #1212: what the crosshair is on, which no other field here answers. A left click
        // reaches the server as an attack frame and a right click produces no frame at all,
        // so the question is what the client believed was under the crosshair at that moment.
        out.add("hit", hitInfo());
        return out;
    }

    /**
     * What the client's crosshair is aimed at right now: {@code Minecraft.hitResult}, the hit
     * result the crosshair is drawn from and the one the client's own use button reads.
     *
     * <p>#1212: this is the field that separates the three ways a click on a body can do
     * nothing. A screen took the click, and {@code screen} in the same record is not
     * {@code none}. The click landed on nothing, and {@code kind} is {@code miss} while the
     * player watched a body. Or the click landed on a body, {@code kind} is {@code entity}, and
     * the front's own records say whether the frame that produced went anywhere.
     *
     * <p>{@code point} is where the ray stopped, the point the client's use button would hand a
     * frame. An entity row's {@code distance} is the client's eye to the nearest point of that
     * body's box, the measurement the reach predicate compares, and {@code inReach} is that
     * predicate's answer: a body it refuses is one the client's use button would not press. That
     * distance is not the feet-to-body {@code distance} the {@code entities} op reports.
     *
     * <p>Read-only, and it takes no argument: the crosshair is the client's own, so there is
     * nothing for a caller to name.
     */
    private JsonObject hitInfo() {
        JsonObject out = new JsonObject();
        HitResult hit = mc.hitResult;
        // A miss arrives as a BlockHitResult whose type is MISS (BlockHitResult.miss), so the
        // type decides and never the class: an instanceof check alone would call the sky a block.
        if (hit == null || hit.getType() == HitResult.Type.MISS) {
            out.addProperty("kind", "miss");
            out.add("point", hit == null ? JsonNull.INSTANCE : pointRow(hit.getLocation()));
            return out;
        }
        out.add("point", pointRow(hit.getLocation()));
        if (hit instanceof EntityHitResult aimed) {
            out.addProperty("kind", "entity");
            Entity entity = aimed.getEntity();
            JsonObject row = new JsonObject();
            row.addProperty("id", entity.getId());
            row.addProperty("type", BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString());
            row.addProperty("name", entity.getName().getString());
            // A hit result can stand while there is no player: Minecraft.pick returns early
            // with no level or no player and leaves the last world's value in place, so the two
            // fields the reach predicate answers are null rather than measured against nobody.
            if (mc.player == null) {
                row.add("distance", JsonNull.INSTANCE);
                row.add("inReach", JsonNull.INSTANCE);
            } else {
                row.addProperty("distance",
                    Math.sqrt(entity.getBoundingBox().distanceToSqr(mc.player.getEyePosition())));
                row.addProperty("inReach", mc.player.isWithinEntityInteractionRange(entity, 0.0));
            }
            out.add("entity", row);
        } else {
            out.addProperty("kind", "block");
            BlockHitResult block = (BlockHitResult) hit;
            JsonObject row = new JsonObject();
            row.add("pos", blockRow(block.getBlockPos()));
            // The face the ray entered the block through, under the name the protocol uses
            // ("up", "north"), because the server side of the frame names a face the same way.
            row.addProperty("face", block.getDirection().getName());
            out.add("block", row);
        }
        return out;
    }

    // One point, the shape every payload in this mod writes it in.
    private static JsonObject pointRow(Vec3 point) {
        JsonObject row = new JsonObject();
        row.addProperty("x", point.x);
        row.addProperty("y", point.y);
        row.addProperty("z", point.z);
        return row;
    }

    // One block position, as integers: the coordinates the server side of a frame carries.
    private static JsonObject blockRow(BlockPos pos) {
        JsonObject row = new JsonObject();
        row.addProperty("x", pos.getX());
        row.addProperty("y", pos.getY());
        row.addProperty("z", pos.getZ());
        return row;
    }


    /**
     * Arm the passive recorder: one JSON record per {@code ms} milliseconds, appended to
     * {@code monoplayer-observation.jsonl} under the instance's own directory.
     *
     * <p>It reads the game and writes a file. It presses nothing, and it is not armed by default:
     * the owner asked to arm it while they test, not to carry a log every session.
     *
     * <p>The samples are taken on the client thread, the only thread that may read this state, and
     * the timer thread never waits for one. Two are never in flight at once, so a stalled client
     * frame costs samples rather than writing a queue of records about a world that has moved on.
     */
    private JsonObject watchStart(long ms) {
        if (watchTask != null && !watchTask.isDone()) {
            throw new IllegalStateException("watch is already armed at " + watchIntervalMs + " ms; watch stop first");
        }
        watchFile = new File(mc.gameDirectory, OBSERVATION_FILE);
        try {
            // APPEND, because a second arm continues the log: a session the owner has not sent yet
            // is not this call's to truncate.
            watchWriter = Files.newBufferedWriter(watchFile.toPath(), StandardCharsets.UTF_8,
                StandardOpenOption.CREATE, StandardOpenOption.APPEND);
        } catch (IOException e) {
            watchWriter = null;
            throw new IllegalStateException("the observation file cannot be written: " + e.getMessage());
        }
        watchIntervalMs = ms;
        watchStartedAt = Instant.now().toString();
        watchStoppedAt = null;
        watchStopped = null;
        watchSamples = 0;
        watchFirstT = null;
        watchLastT = null;
        watchPool = Executors.newSingleThreadScheduledExecutor(r -> {
            Thread thread = new Thread(r, "monoplayer-driver-watch");
            thread.setDaemon(true);
            return thread;
        });
        // Immediately, and then every interval: a session that armed the recorder because something
        // was about to happen needs the state at that moment and not one interval later.
        watchTask = watchPool.scheduleAtFixedRate(this::watchTick, 0L, ms, TimeUnit.MILLISECONDS);
        return watchInfo();
    }

    /**
     * Disarm the recorder and answer with what that session wrote. Idempotent: a caller that
     * disarms twice is asking for the state it promises, and a recorder that was never armed
     * answers the same shape with nothing written.
     */
    private JsonObject watchStop() {
        if (watchTask != null) {
            watchTask.cancel(false);
            watchTask = null;
        }
        if (watchPool != null) {
            watchPool.shutdownNow();
            watchPool = null;
        }
        if (watchWriter != null) {
            try {
                watchWriter.close();
            } catch (IOException e) {
                System.err.println("[monoplayer-driver] the observation file did not close cleanly: " + e.getMessage());
            }
            watchWriter = null;
        }
        if (watchStartedAt != null && watchStoppedAt == null) {
            watchStoppedAt = Instant.now().toString();
        }
        return watchInfo();
    }

    /**
     * What the recorder holds right now: whether it is armed, where its file is, the interval it
     * was armed at, the session's clock, how many records it wrote and how large the file is.
     *
     * <p>One answer shape for all three actions, so a caller reads the same fields whether it
     * armed, disarmed or asked. The file is named even when the recorder was never armed, because
     * a caller's next question is where the log would be.
     */
    private JsonObject watchInfo() {
        File file = watchFile == null ? new File(mc.gameDirectory, OBSERVATION_FILE) : watchFile;
        JsonObject out = new JsonObject();
        out.addProperty("armed", watchTask != null && !watchTask.isDone());
        out.addProperty("file", file.getAbsolutePath());
        out.addProperty("intervalMs", watchIntervalMs);
        out.addProperty("startedAt", watchStartedAt);
        out.addProperty("stoppedAt", watchStoppedAt);
        // Why the recorder disarmed itself, when a caller did not. Null is the ordinary case.
        out.addProperty("stopped", watchStopped);
        out.addProperty("samples", watchSamples);
        // The bytes on disk, which is the whole file and not this session's share of it.
        out.addProperty("bytes", file.isFile() ? file.length() : 0L);
        out.addProperty("firstT", watchFirstT);
        out.addProperty("lastT", watchLastT);
        return out;
    }

    // The interval a caller asked for, refused rather than clamped: a recorder silently given
    // another interval would answer about a session nobody asked for. The floor is one client tick.
    private static long watchInterval(JsonObject request) {
        if (!request.has("ms") || request.get("ms").isJsonNull()) {
            return DEFAULT_WATCH_INTERVAL_MS;
        }
        JsonElement value = request.get("ms");
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException("watch takes ms as a number of milliseconds, got " + value);
        }
        long ms = value.getAsLong();
        if (ms < MIN_WATCH_INTERVAL_MS) {
            throw new IllegalArgumentException("watch takes ms of at least " + MIN_WATCH_INTERVAL_MS
                + " milliseconds, one client tick, got " + ms);
        }
        return ms;
    }

    // One tick of the recorder's thread. The state is read on the client thread and nowhere else.
    private void watchTick() {
        if (!watchSampling.compareAndSet(false, true)) {
            return;
        }
        mc.execute(() -> {
            try {
                watchAppend(watchRecord(Instant.now().toString()));
            } catch (Exception e) {
                // A recorder that threw would disarm the session it exists for, so the failure is
                // reported on stderr and the next sample is taken.
                System.err.println("[monoplayer-driver] watch sample failed: " + e.getMessage());
            } finally {
                watchSampling.set(false);
            }
        });
    }

    /**
     * One record of the observation log: the wall clock, then the whole {@code status} payload,
     * then the one count a session is read with.
     *
     * <p>It is the status payload and not a second field list, because two lists over one client
     * state drift and nothing notices: this op's own sibling refactored two walks over one level
     * for that reason (#1210). So the record carries the screen, the world, the player, the held
     * item, the hunger bar and the crosshair, and a reader who has read {@code status} has read
     * this.
     */
    private JsonObject watchRecord(String t) {
        JsonObject record = new JsonObject();
        // ISO-8601 UTC, the clock every log line in this repo writes (new Date().toISOString() in
        // src/service/ and src/ladder/), so a record lines up with the proxy's journal by its own
        // t rather than by where it sits in a file. The journal's own record carries epoch
        // milliseconds, so whoever joins the two files converts one side.
        record.addProperty("t", t);
        for (Map.Entry<String, JsonElement> field : status().entrySet()) {
            record.add(field.getKey(), field.getValue());
        }
        record.addProperty("entitiesNear",
            mc.level == null || mc.player == null ? null : nearCount(DEFAULT_ENTITY_RADIUS));
        return record;
    }

    // How many bodies the client's level holds within radius blocks of the player it controls. A
    // count, and not the sorted rows an entities read answers with: the record wants one number.
    private int nearCount(double radius) {
        double limit = radius * radius;
        Vec3 center = mc.player.position();
        int near = 0;
        for (Entity entity : mc.level.entitiesForRendering()) {
            if (entity.distanceToSqr(center) <= limit) {
                near++;
            }
        }
        return near;
    }

    // One record, one line, flushed. Nothing closes this file for the recorder: quit stops the
    // client and exits, and tools/nath.sh kill sends a signal, so a buffered record is a sample the
    // session loses. A write that throws disarms the recorder rather than spinning on a file it
    // cannot write.
    private void watchAppend(JsonObject record) {
        if (watchWriter == null) {
            return;
        }
        try {
            if (watchFile.length() >= MAX_OBSERVATION_BYTES) {
                watchStopped = "bytes";
                watchStop();
                return;
            }
            watchWriter.write(record.toString());
            watchWriter.newLine();
            watchWriter.flush();
        } catch (IOException e) {
            watchStopped = "io";
            watchStop();
            return;
        }
        watchSamples++;
        if (watchFirstT == null) {
            watchFirstT = record.get("t").getAsString();
        }
        watchLastT = record.get("t").getAsString();
    }

    private String remoteAddress() {
        if (mc.getConnection() == null || mc.getConnection().getConnection() == null) {
            return null;
        }
        java.net.SocketAddress address = mc.getConnection().getConnection().getRemoteAddress();
        return address instanceof java.net.InetSocketAddress inet
            ? inet.getAddress().getHostAddress() + ":" + inet.getPort()
            : (address == null ? null : address.toString());
    }

    /**
     * Read the current screen: class, title, narration, buttons and, for
     * disconnect/connection screens, the reason as it is shown to the player.
     * The disconnect reason is private on DisconnectedScreen, so the narration
     * (which carries it) is reported instead.
     */
    private JsonObject screenInfo() {
        JsonObject out = new JsonObject();
        Screen screen = mc.gui.screen();
        String className;
        Component title;
        Component narration;
        if (screen == null) {
            className = "none";
            title = null;
            narration = null;
            out.add("buttons", new JsonArray());
        } else {
            className = screen.getClass().getName();
            title = screen.getTitle();
            narration = screen.getNarrationMessage();
            out.add("buttons", widgetRows(widgetsOn(screen)));
        }
        out.addProperty("screen", className);
        out.addProperty("title", stringOf(title));
        out.addProperty("narration", stringOf(narration));
        if (screen instanceof DisconnectedScreen || screen instanceof ConnectScreen
                || screen instanceof ErrorScreen) {
            // Public message only: the raw reason fields are private, and the
            // narration already spells the same text out for the player.
            out.addProperty("reason", stringOf(narration != null ? narration : title));
        }
        return out;
    }

    private static String stringOf(Component component) {
        return component == null ? null : component.getString();
    }

    /**
     * Every widget the screen draws or hands a click to, in the order the screen holds
     * them: its own children, then whatever a container among them holds.
     *
     * <p>A dialog screen's action buttons are grandchildren. The client builds a
     * {@code MultiButtonDialogScreen} with a {@code ScrollableLayout$Container} as the
     * screen child that holds them, and that container's message is
     * {@code CommonComponents.EMPTY}, so a walk that stopped at the screen's own children
     * reported an empty-labelled box in place of the row a player presses (#1198). The
     * walk descends into a container the way vanilla dispatch does
     * ({@code ContainerEventHandler.mouseClicked}), so every row this reports is a row a
     * click can reach and the reverse holds too.
     *
     * <p>One list, read by {@code screen}, by {@code click} and by {@code clickAt}, so a
     * press can only land on a row a read reported. The list holds a container as well as
     * its children, and a container is not pressable: that is what the {@code class} field
     * on a row is for, so a caller can tell the box from the row inside it.
     */
    private static List<AbstractWidget> widgetsOn(Screen screen) {
        List<AbstractWidget> widgets = new ArrayList<>();
        if (screen != null) {
            collectWidgets(screen.children(), widgets);
        }
        return widgets;
    }

    private static void collectWidgets(List<? extends GuiEventListener> children, List<AbstractWidget> out) {
        for (GuiEventListener child : children) {
            if (child instanceof AbstractWidget widget) {
                out.add(widget);
            }
            if (child instanceof ContainerEventHandler container) {
                collectWidgets(container.children(), out);
            }
        }
    }

    private static JsonArray widgetRows(List<AbstractWidget> widgets) {
        JsonArray rows = new JsonArray();
        for (AbstractWidget widget : widgets) {
            JsonObject row = new JsonObject();
            row.addProperty("label", widget.getMessage().getString());
            // The widget's class, so a reader can tell a row it can press from a box that
            // only holds rows. Both carry a rectangle and only one of them is pressed,
            // which is the difference #1198 turned on. Not `type`: that key already
            // names a registry id in `entities`.
            row.addProperty("class", widget.getClass().getName());
            row.addProperty("active", widget.isActive());
            row.addProperty("visible", widget.visible);
            row.addProperty("x", widget.getX());
            row.addProperty("y", widget.getY());
            row.addProperty("width", widget.getWidth());
            row.addProperty("height", widget.getHeight());
            rows.add(row);
        }
        return rows;
    }

    // The label column of the rows above, so an answer can carry the labels without a
    // second walk.
    private static JsonArray labelsOf(JsonArray rows) {
        JsonArray labels = new JsonArray();
        for (JsonElement row : rows) {
            labels.add(row.getAsJsonObject().get("label"));
        }
        return labels;
    }

    /**
     * One answer shape for both press ops: the press when a widget took it, and what the
     * screen offered when none did. The refusal carries the labels `click` has always
     * reported, the rows behind them, and the row the point landed on when the caller
     * asked by point. A label alone cannot name the container the picker draws, so the
     * rectangle is here as well (#1198).
     */
    private static JsonObject pressAnswer(String what, JsonObject result) {
        if (result.get("clicked").getAsBoolean()) {
            return ok(result);
        }
        JsonObject out = error(what);
        // "nothing there" and "that row takes no click" are different findings and read
        // the same without the row.
        if (result.has("refused")) {
            out.add("refused", result.get("refused"));
        }
        out.add("labels", result.get("labels"));
        out.add("rows", result.get("rows"));
        return out;
    }

    // A distance in a sentence: two decimals of a block is more than a refusal needs and reads
    // as precision it does not have.
    private static String oneDecimal(double value) {
        return String.format(Locale.ROOT, "%.1f", value);
    }

    // A number a caller actually sent. Not `has`: Gson answers true for a JSON null, so
    // a client that forwards a missing argument would reach getAsInt and throw.
    private static boolean isNumber(JsonObject request, String name) {
        JsonElement value = request.get(name);
        return value != null && value.isJsonPrimitive() && value.getAsJsonPrimitive().isNumber();
    }

    /**
     * Press a button on the current screen by case-insensitive label substring
     * (or by index) without window focus; the synthetic input is delivered
     * straight to the widget on the render thread. Returns the visible button
     * labels either way so the caller can pick a better match.
     *
     * <p>The candidates are {@link #widgetsOn}'s list, so a button this op cannot name is
     * a button {@code screen} does not report either. An index counts the visible buttons
     * of that list, in the order the screen holds them.
     */
    private JsonObject clickButton(String label, int index) {
        JsonObject out = new JsonObject();
        JsonArray labels = new JsonArray();
        List<AbstractButton> buttons = new ArrayList<>();
        Screen screen = mc.gui.screen();
        List<AbstractWidget> widgets = widgetsOn(screen);
        for (AbstractWidget widget : widgets) {
            if (widget instanceof AbstractButton button && button.visible) {
                labels.add(button.getMessage().getString());
                buttons.add(button);
            }
        }
        out.add("labels", labels);
        out.add("rows", widgetRows(widgets));
        out.addProperty("clicked", false);
        if (screen == null) {
            out.addProperty("error", "no screen");
            return out;
        }
        AbstractButton target = null;
        if (label != null) {
            String needle = label.toLowerCase(Locale.ROOT);
            for (AbstractButton button : buttons) {
                if (button.getMessage().getString().toLowerCase(Locale.ROOT).contains(needle)) {
                    target = button;
                    break;
                }
            }
        } else if (index >= 0 && index < buttons.size()) {
            target = buttons.get(index);
        }
        if (target == null) {
            return out;
        }
        Component targetLabel = target.getMessage();
        double centerX = target.getX() + target.getWidth() / 2.0;
        double centerY = target.getY() + target.getHeight() / 2.0;
        // The same press `clickAt` delivers, from the button's own centre: the widget
        // decides whether it takes the click, so a visible button that is inactive is
        // refused rather than pressed. `onPress` skipped both checks, and two press
        // mechanisms that disagree about which widgets are pressable is #1198 again.
        if (!target.mouseClicked(new MouseButtonEvent(centerX, centerY, new MouseButtonInfo(0, 0)), false)) {
            out.addProperty("refused", target.getClass().getName());
            return out;
        }
        out.addProperty("clicked", true);
        out.addProperty("label", targetLabel.getString());
        out.addProperty("screen", mc.gui.screen() == null ? "none" : mc.gui.screen().getClass().getName());
        return out;
    }

    /**
     * Press whatever the screen gives a click at {@code (x, y)} to, the point a
     * {@code screen} read reported.
     *
     * <p>The row is chosen by {@link #rowAt}, which is the client's own
     * {@code getChildAt} descent, and the click is delivered with
     * {@link AbstractWidget#mouseClicked}, the call that descent's dispatch ends in. Both
     * are the client's, so this op cannot disagree with what a person's click would reach.
     *
     * <p>The row is then required to be one {@link #widgetsOn} reports, which is the list
     * {@code screen} reads: a widget the screen dispatches to but a read never shows is
     * refused, because a press a caller cannot name is a press that proves nothing.
     *
     * <p>Reports the row it pressed, and the rows it could not press when the point is on
     * nothing, on a row that takes no click, or on one no read reports.
     */
    private JsonObject clickAt(int x, int y) {
        JsonObject out = new JsonObject();
        Screen screen = mc.gui.screen();
        List<AbstractWidget> widgets = widgetsOn(screen);
        JsonArray rows = widgetRows(widgets);
        out.add("labels", labelsOf(rows));
        out.add("rows", rows);
        out.addProperty("clicked", false);
        if (screen == null) {
            out.addProperty("error", "no screen");
            return out;
        }
        AbstractWidget target = rowAt(screen, x, y);
        if (target == null) {
            return out;
        }
        // The widget under the point still may not take the click: a body label, a
        // container with nothing at this point, or a row no read reports. Say which row
        // refused rather than reporting a press that wrote nothing.
        if (!widgets.contains(target)
                || !target.mouseClicked(new MouseButtonEvent(x, y, new MouseButtonInfo(0, 0)), false)) {
            out.addProperty("refused", target.getClass().getName());
            return out;
        }
        out.addProperty("clicked", true);
        out.addProperty("label", target.getMessage().getString());
        out.addProperty("class", target.getClass().getName());
        out.addProperty("x", x);
        out.addProperty("y", y);
        out.addProperty("screen", mc.gui.screen() == null ? "none" : mc.gui.screen().getClass().getName());
        return out;
    }

    /**
     * The widget a click at {@code (x, y)} reaches: the client's own
     * {@code getChildAt} descent, followed down while the widget it picks holds children.
     *
     * <p>A container answers for its own box and its children answer for theirs, so a row
     * a container has scrolled out of view is not reached: the point is on the container
     * and on none of its children, so the descent stops at the container and the press is
     * refused. Null when no child holds the point, or when what holds it is not a widget.
     */
    private static AbstractWidget rowAt(Screen screen, double x, double y) {
        GuiEventListener target = screen.getChildAt(x, y).orElse(null);
        while (target instanceof ContainerEventHandler container) {
            GuiEventListener deeper = container.getChildAt(x, y).orElse(null);
            if (deeper == null) {
                break;
            }
            target = deeper;
        }
        return target instanceof AbstractWidget widget ? widget : null;
    }

    /**
     * Break through the normal input path: aim at the block, hold attack for
     * {@code ms}, then release. {@code MultiPlayerGameMode.destroyBlock} only
     * mutates the client level and never tells the server, so it cannot be used
     * for a multiplayer break.
     */
    private CompletableFuture<JsonObject> breakBlock(JsonObject request, long ms) {
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        mc.execute(() -> {
            try {
                requireWorld();
                // Default to the ground block in front, never the one directly
                // under the player: on void/thin maps that drops them into the
                // void. Callers that really want the footing pass coordinates.
                BlockPos pos = request.has("x")
                    ? new BlockPos(request.get("x").getAsInt(), request.get("y").getAsInt(), request.get("z").getAsInt())
                    : mc.player.blockPosition().below().relative(mc.player.getDirection());
                BlockState before = mc.level.getBlockState(pos);
                aimAt(pos);
                mc.options.keyAttack.setDown(true);
                scheduler.schedule(() -> mc.execute(() -> {
                    mc.options.keyAttack.setDown(false);
                    BlockState after = mc.level.getBlockState(pos);
                    JsonObject out = new JsonObject();
                    out.addProperty("x", pos.getX());
                    out.addProperty("y", pos.getY());
                    out.addProperty("z", pos.getZ());
                    out.addProperty("before", before.getBlock().toString());
                    out.addProperty("after", after.getBlock().toString());
                    out.addProperty("broke", after.isAir());
                    future.complete(out);
                }), ms, TimeUnit.MILLISECONDS);
            } catch (Exception e) {
                future.completeExceptionally(e);
            }
        });
        return future;
    }

    private void aimAt(BlockPos pos) {
        aimAt(Vec3.atCenterOf(pos));
    }

    private void aimAt(Vec3 target) {
        Vec3 eye = mc.player.getEyePosition();
        double dx = target.x - eye.x;
        double dy = target.y - eye.y;
        double dz = target.z - eye.z;
        double horizontal = Math.sqrt(dx * dx + dz * dz);
        mc.player.setYRot((float) (Math.toDegrees(Math.atan2(dz, dx)) - 90.0));
        mc.player.setXRot((float) -Math.toDegrees(Math.atan2(dy, horizontal)));
    }

    /**
     * Place through the normal input path: aim at the top face of the support
     * block and hold use for one or two ticks. The direct {@code useItemOn}
     * call predicts locally but can be rejected when the packet does not carry
     * a contact point the server accepts.
     */
    private CompletableFuture<JsonObject> placeBlock(JsonObject request, long ms) {
        CompletableFuture<JsonObject> future = new CompletableFuture<>();
        mc.execute(() -> {
            try {
                requireWorld();
                ItemStack held = mc.player.getInventory().getSelectedItem();
                if (held.isEmpty()) {
                    throw new IllegalStateException("selected hotbar slot is empty; run /give first");
                }
                boolean explicit = request.has("x");
                BlockPos base = explicit
                    ? new BlockPos(request.get("x").getAsInt(), request.get("y").getAsInt(), request.get("z").getAsInt())
                    : mc.player.blockPosition().below().relative(mc.player.getDirection());
                BlockPos target = base.above();
                BlockState baseBefore = mc.level.getBlockState(base);
                BlockState targetBefore = mc.level.getBlockState(target);
                aimAt(Vec3.atBottomCenterOf(target));
                mc.options.keyUse.setDown(true);
                scheduler.schedule(() -> mc.execute(() -> {
                    mc.options.keyUse.setDown(false);
                    BlockState targetAfter = mc.level.getBlockState(target);
                    JsonObject out = new JsonObject();
                    out.addProperty("baseX", base.getX());
                    out.addProperty("baseY", base.getY());
                    out.addProperty("baseZ", base.getZ());
                    out.addProperty("baseSource", explicit ? "explicit" : "front");
                    out.addProperty("baseBlock", baseBefore.getBlock().toString());
                    out.addProperty("targetBefore", targetBefore.getBlock().toString());
                    out.addProperty("targetBlock", targetAfter.getBlock().toString());
                    out.addProperty("placed", !targetAfter.isAir());
                    out.addProperty("held", held.getItem().toString());
                    future.complete(out);
                }), ms, TimeUnit.MILLISECONDS);
            } catch (Exception e) {
                future.completeExceptionally(e);
            }
        });
        return future;
    }

    /**
     * Right-click an entity through {@code MultiPlayerGameMode.interact}, the call the client's
     * own use button reaches with a body under the crosshair.
     *
     * <p>It writes one {@code ServerboundInteractPacket}, then runs the client's local
     * prediction and returns what that answered; this op drops the answer, because a client's
     * prediction is not the server's and reporting it would claim a delivery no client can see.
     * It builds no frame of its own, so the frame a run measures is the client's.
     *
     * <p>The target is the client's own pick when no id is given ({@code mc.hitResult}, the hit
     * result the crosshair is drawn from), and the body that id names in the client's own level
     * otherwise. Both forms answer with the row {@code entities} reports for that body and with
     * the point the frame carries, so an answer can be read against the read that named the id.
     *
     * <p>It says which call it made and not where the frame went. A spectator's frames are
     * dropped by the front by design (#269), and only the front's records can say so; an op that
     * claimed delivery would turn that drop into a result it never had.
     */
    private JsonObject interact(Integer id) {
        requireWorld();
        if (mc.getConnection() == null) {
            throw new IllegalStateException("not connected: there is no socket to write a frame to");
        }
        JsonObject out = new JsonObject();
        Entity target;
        EntityHitResult hit;
        if (id == null) {
            if (!(mc.hitResult instanceof EntityHitResult aimed)) {
                return notAimed("no entity under the crosshair (yaw " + mc.player.getYRot()
                    + ", pitch " + mc.player.getXRot() + ")");
            }
            target = aimed.getEntity();
            hit = aimed;
            out.addProperty("targeted", "crosshair");
        } else {
            target = mc.level.getEntity(id);
            if (target == null) {
                return notAimed("no entity with id " + id + " in this client's level");
            }
            // The point a named body is pressed at: the centre of its own box, which is the one
            // place the vector the frame carries is certainly inside the box the server checks it
            // against.
            hit = new EntityHitResult(target, target.getBoundingBox().getCenter());
            out.addProperty("targeted", "id");
        }
        // The client's own use button refuses an out-of-reach body before it presses
        // (Minecraft.startUseItem), and the server discards an out-of-reach interact with no
        // reply at all (ServerGamePacketListenerImpl.handleInteract). A frame written here
        // would be one the world never reads, which reads afterwards as a silent backend: the
        // false green this op exists to tell apart. The check is the client's own predicate, so
        // the op and the use button agree about reach.
        if (!mc.player.isWithinEntityInteractionRange(target, 0.0)) {
            // The distance the gate itself compared: eye to the nearest point of the body's box.
            // The row's `distance` is the feet-to-body number `entities` reports, and quoting
            // that beside the reach would be a second measurement dressed as the same one.
            double gap = Math.sqrt(target.getBoundingBox().distanceToSqr(mc.player.getEyePosition()));
            JsonObject refused = new JsonObject();
            refused.addProperty("reason", "the nearest point of entity " + target.getId() + " is "
                + oneDecimal(gap) + " blocks from the client's eye and its reach is "
                + oneDecimal(mc.player.entityInteractionRange())
                + ", so the client's own use button would not press it");
            refused.addProperty("inLevel", entitiesInLevel());
            // The body the caller named, and no `nearest`: this refusal is about that one.
            refused.add("entity", entityRow(target, mc.player.position()));
            return refused;
        }
        mc.gameMode.interact(mc.player, target, hit, InteractionHand.MAIN_HAND);
        // The name the proxy's records and journal give this frame (vendor 26.2 protocol data,
        // `use_entity`), so one answer and one front record read as the same event.
        out.addProperty("frame", "use_entity");
        out.addProperty("hand", "main_hand");
        out.addProperty("shiftKeyDown", mc.player.isShiftKeyDown());
        // The distance the gate above used, reported so the answer carries the boundary it was
        // pressed inside and the refusal's sentence has the number it quoted.
        out.addProperty("reach", mc.player.entityInteractionRange());
        out.add("entity", entityRow(target, mc.player.position()));
        Vec3 point = hit.getLocation();
        JsonObject where = new JsonObject();
        where.addProperty("x", point.x);
        where.addProperty("y", point.y);
        where.addProperty("z", point.z);
        out.add("hit", where);
        return out;
    }

    /**
     * What an interact answers when it reached no body: the sentence, how many bodies the client's
     * level held, and the nearest one this client does not drive. A read that found nothing to
     * press can still say whether the world held anything to aim at, so an empty level and a
     * crosshair on the sky are two findings and not one.
     */
    private JsonObject notAimed(String reason) {
        Vec3 center = mc.player.position();
        // The nearest body this client does not drive: a refusal that named the caller's own
        // body would point a run at the one row it cannot miss. Every body the level holds,
        // because the square of Double.MAX_VALUE is still past any distance a level can span.
        Entity nearest = entitiesNear(Double.MAX_VALUE, center).stream()
            .filter(entity -> entity != mc.player)
            .findFirst()
            .orElse(null);
        JsonObject out = new JsonObject();
        out.addProperty("reason", reason);
        out.addProperty("inLevel", entitiesInLevel());
        out.add("nearest", nearest == null ? null : entityRow(nearest, center));
        return out;
    }

    /**
     * One answer shape for both interact refusals, so an id this level does not hold and a
     * crosshair on nothing cannot describe the client's world differently. The press is the only
     * path to a success envelope.
     */
    private static JsonObject interactAnswer(JsonObject result) {
        if (!result.has("reason")) {
            return ok(result);
        }
        JsonObject out = error(result.get("reason").getAsString());
        // Whatever the refusal offered, in the one envelope. A field added to one refusal and
        // forgotten here would answer a caller with the sentence and nothing to read it against.
        for (String field : new String[] { "inLevel", "entity", "nearest" }) {
            if (result.has(field)) {
                out.add(field, result.get(field));
            }
        }
        return out;
    }

    private JsonObject takeScreenshot() throws Exception {
        CompletableFuture<String> future = new CompletableFuture<>();
        mc.execute(() -> {
            String name = "driver-" + System.currentTimeMillis() + ".png";
            File file = new File(new File(mc.gameDirectory, "screenshots"), name);
            RenderTarget target = mc.gameRenderer.mainRenderTarget();
            Screenshot.grab(mc.gameDirectory, name, target, 1, component -> future.complete(file.getAbsolutePath()));
        });
        JsonObject out = new JsonObject();
        out.addProperty("path", future.get(TIMEOUT_SECONDS, TimeUnit.SECONDS));
        return out;
    }


    // --- skin and packet injection (#99) ---

    /**
     * The client's own view of the skin question: which texture the player it
     * controls renders, which texture every player_info entry resolves to, and
     * the textures properties those entries carry. A skin the client accepted
     * reports a skin texture path; one it rejected reports the default
     * (steve/alex) path, so the two are distinguishable without a screenshot.
     */
    private JsonObject skinInfo() {
        JsonObject out = new JsonObject();
        ClientPacketListener conn = mc.getConnection();
        out.addProperty("connected", conn != null);
        out.addProperty("camera", mc.options.getCameraType().name());
        if (mc.getUser() != null) {
            out.addProperty("sessionName", mc.getUser().getName());
            out.addProperty("sessionUuid", String.valueOf(mc.getUser().getProfileId()));
        }
        if (mc.player != null) {
            JsonObject self = new JsonObject();
            self.addProperty("uuid", mc.player.getUUID().toString());
            self.addProperty("name", mc.player.getName().getString());
            self.add("skin", describeSkin(mc.player.getSkin()));
            out.add("self", self);
        }
        JsonArray players = new JsonArray();
        if (conn != null) {
            List<String> listed = new ArrayList<>();
            for (PlayerInfo info : conn.getListedOnlinePlayers()) {
                listed.add(info.getProfile().id().toString());
            }
            for (PlayerInfo info : conn.getOnlinePlayers()) {
                GameProfile profile = info.getProfile();
                JsonObject row = new JsonObject();
                row.addProperty("uuid", profile.id().toString());
                row.addProperty("name", profile.name());
                row.addProperty("listed", listed.contains(profile.id().toString()));
                row.add("skin", describeSkin(info.getSkin()));
                row.add("textures", describeTextures(profile));
                players.add(row);
            }
        }
        out.add("players", players);
        return out;
    }

    private static JsonObject describeSkin(PlayerSkin skin) {
        if (skin == null) {
            return null;
        }
        JsonObject row = new JsonObject();
        row.addProperty("body", skin.body() == null ? null : skin.body().texturePath().toString());
        row.addProperty("cape", skin.cape() == null ? null : skin.cape().texturePath().toString());
        row.addProperty("model", skin.model() == null ? null : skin.model().getSerializedName());
        row.addProperty("secure", skin.secure());
        return row;
    }

    private static JsonArray describeTextures(GameProfile profile) {
        JsonArray rows = new JsonArray();
        for (Property property : profile.properties().get("textures")) {
            JsonObject row = new JsonObject();
            row.addProperty("name", property.name());
            row.addProperty("value", property.value());
            row.addProperty("signature", property.signature());
            row.addProperty("signed", property.hasSignature());
            rows.add(row);
        }
        return rows;
    }

    // --- the client's world, read on the client thread (#675) ---

    /**
     * One row per entity the client holds in its level, within {@code radius}
     * blocks of the player it controls: the client's own entity id, the registry
     * type, the UUID, the name the client draws, the position, whether it is the
     * local player, and for a player the skin the client resolved for that body.
     *
     * <p>This is the world, not the listing. {@link #skinInfo()} reads
     * {@code ClientPacketListener.getOnlinePlayers()}, so it can report a
     * {@code player_info} entry for a UUID whose body the client never draws. This
     * answers the other question: is a body standing in that client's world. A skin
     * row still says nothing about which textures property produced it, and neither
     * op says a person saw anything.
     *
     * <p>Read-only: it iterates the level's entity collection and touches no socket,
     * no packet handler, and no render target.
     */
    private JsonObject entityInfo(double radius) {
        requireWorld();
        Vec3 center = mc.player.position();
        int held = entitiesInLevel();
        // Nearest first, so a reader sees the bodies this client holds beside it before the ones
        // across the chunk, and capped so one answer stays a payload a caller can read.
        List<Entity> near = entitiesNear(radius, center);
        boolean truncated = near.size() > MAX_ENTITY_ROWS;
        if (truncated) {
            near = near.subList(0, MAX_ENTITY_ROWS);
        }

        JsonObject out = new JsonObject();
        // The dimension's registry name, the form every other row here uses
        // ("minecraft:overworld"), not ResourceKey's debug rendering.
        out.addProperty("dimension", mc.level.dimension().identifier().toString());
        out.addProperty("radius", radius);
        JsonObject centerRow = new JsonObject();
        centerRow.addProperty("x", center.x);
        centerRow.addProperty("y", center.y);
        centerRow.addProperty("z", center.z);
        out.add("center", centerRow);
        // How many the client held in this level before the radius filtered it: an
        // entity read of a world with a player in it is never empty of itself, so
        // zero says the read is wrong. Named for the level rather than "held",
        // which the status payload already uses for the held item. The local player
        // is the row with "local": true, so the payload carries it once.
        out.addProperty("inLevel", held);
        out.addProperty("truncated", truncated);
        JsonArray rows = new JsonArray();
        for (Entity entity : near) {
            rows.add(entityRow(entity, center));
        }
        out.add("entities", rows);
        return out;
    }

    // How many entities this client's level holds, before any radius filters them. The
    // entities read reports it, so a caller can tell a filtered answer from an empty level,
    // and the interact refusal reports the same number for the same reason.
    private int entitiesInLevel() {
        int held = 0;
        for (Entity entity : mc.level.entitiesForRendering()) {
            held++;
        }
        return held;
    }

    // The bodies within `radius` of `center`, nearest first. One walk, because the entities
    // read and the interact refusal must agree about which body is nearest: two comparisons
    // over one level is how they would come to name different bodies for one world.
    private List<Entity> entitiesNear(double radius, Vec3 center) {
        double limit = radius * radius;
        List<Entity> near = new ArrayList<>();
        for (Entity entity : mc.level.entitiesForRendering()) {
            if (entity.distanceToSqr(center) <= limit) {
                near.add(entity);
            }
        }
        near.sort(Comparator.comparingDouble(entity -> entity.distanceToSqr(center)));
        return near;
    }

    // The radius a caller asked for, refused rather than clamped: a radius the mod
    // silently rewrote would answer about a different region than the one asked for.
    private static double entityRadius(JsonObject request) {
        if (!request.has("radius") || request.get("radius").isJsonNull()) {
            return DEFAULT_ENTITY_RADIUS;
        }
        JsonElement value = request.get("radius");
        if (!value.isJsonPrimitive() || !value.getAsJsonPrimitive().isNumber()) {
            throw new IllegalArgumentException("radius must be a number of blocks, got " + value);
        }
        double radius = value.getAsDouble();
        if (radius < 0.0) {
            throw new IllegalArgumentException("radius must be zero or more, got " + radius);
        }
        return radius;
    }

    private JsonObject entityRow(Entity entity, Vec3 center) {
        JsonObject row = new JsonObject();
        row.addProperty("id", entity.getId());
        row.addProperty("type", BuiltInRegistries.ENTITY_TYPE.getKey(entity.getType()).toString());
        row.addProperty("uuid", entity.getUUID().toString());
        row.addProperty("name", entity.getName().getString());
        JsonObject pos = new JsonObject();
        pos.addProperty("x", entity.getX());
        pos.addProperty("y", entity.getY());
        pos.addProperty("z", entity.getZ());
        row.add("pos", pos);
        row.addProperty("distance", Math.sqrt(entity.distanceToSqr(center)));
        row.addProperty("local", entity == mc.player);
        boolean player = entity instanceof AbstractClientPlayer;
        row.addProperty("player", player);
        row.add("skin", player ? describeSkin(((AbstractClientPlayer) entity).getSkin()) : null);
        return row;
    }

    private JsonObject setPerspective(String mode) {
        CameraType type = switch (mode) {
            case "first" -> CameraType.FIRST_PERSON;
            case "third_front" -> CameraType.THIRD_PERSON_FRONT;
            default -> CameraType.THIRD_PERSON_BACK;
        };
        mc.options.setCameraType(type);
        JsonObject out = new JsonObject();
        out.addProperty("camera", mc.options.getCameraType().name());
        return out;
    }

    /**
     * One clientbound player_info frame, as bytes, through the client's decoder
     * and its player_info handler. The caller builds the bytes with the same
     * protocol data the proxy uses, so the frame is the frame a server sends.
     *
     * An entry is only created when the client holds none for that UUID
     * (ClientPacketListener.handlePlayerInfoUpdate uses putIfAbsent), so an
     * injection for a player the client already knows changes nothing. The
     * response reports that case rather than pretending the frame did
     * something.
     */
    private JsonObject injectPlayerInfo(String hex) {
        requireWorld();
        ClientPacketListener conn = mc.getConnection();
        if (conn == null) {
            throw new IllegalStateException("not connected");
        }
        byte[] bytes = hexToBytes(hex);
        RegistryFriendlyByteBuf buf = new RegistryFriendlyByteBuf(
            Unpooled.wrappedBuffer(bytes), mc.level.registryAccess());
        ClientboundPlayerInfoUpdatePacket packet = ClientboundPlayerInfoUpdatePacket.STREAM_CODEC.decode(buf);
        if (buf.readableBytes() != 0) {
            throw new IllegalStateException("frame has " + buf.readableBytes() + " trailing bytes");
        }
        JsonObject out = new JsonObject();
        JsonArray actions = new JsonArray();
        for (ClientboundPlayerInfoUpdatePacket.Action action : packet.actions()) {
            actions.add(action.name());
        }
        out.add("actions", actions);
        JsonArray entries = new JsonArray();
        for (ClientboundPlayerInfoUpdatePacket.Entry entry : packet.entries()) {
            JsonObject row = new JsonObject();
            row.addProperty("uuid", entry.profileId().toString());
            row.addProperty("name", entry.profile() == null ? null : entry.profile().name());
            row.addProperty("listed", entry.listed());
            row.addProperty("entryExistedBefore", conn.getPlayerInfo(entry.profileId()) != null);
            if (entry.profile() != null) {
                row.add("textures", describeTextures(entry.profile()));
            }
            entries.add(row);
        }
        out.add("entries", entries);
        out.addProperty("bytes", bytes.length);
        packet.handle(conn);
        out.addProperty("delivered", true);
        return out;
    }

    private static byte[] hexToBytes(String hex) {
        String clean = hex == null ? "" : hex.trim();
        if (clean.isEmpty() || clean.length() % 2 != 0) {
            throw new IllegalArgumentException("hex must be an even-length string, got " + clean.length() + " chars");
        }
        byte[] out = new byte[clean.length() / 2];
        for (int i = 0; i < out.length; i++) {
            int high = Character.digit(clean.charAt(i * 2), 16);
            int low = Character.digit(clean.charAt(i * 2 + 1), 16);
            if (high < 0 || low < 0) {
                throw new IllegalArgumentException("hex has a non-hex digit at index " + (i * 2));
            }
            out[i] = (byte) ((high << 4) | low);
        }
        return out;
    }

    private void requireWorld() {
        if (mc.player == null || mc.level == null || mc.gameMode == null) {
            throw new IllegalStateException("not in a world");
        }
    }

    private static JsonObject ok(JsonObject value) {
        JsonObject out = new JsonObject();
        out.addProperty("ok", true);
        out.add("data", value);
        return out;
    }

    private static JsonObject error(String message) {
        JsonObject out = new JsonObject();
        out.addProperty("ok", false);
        out.addProperty("error", message);
        return out;
    }
}
