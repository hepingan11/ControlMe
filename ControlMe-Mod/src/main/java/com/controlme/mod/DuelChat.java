package com.controlme.mod;

import java.util.regex.Pattern;

final class DuelChat {
    private static final Pattern STOP = Pattern.compile(
        "^(?:请|马上|现在)?\\s*(?:停|停手|停下|停止|取消|结束|别打了|别打我|不要打了|不打了"
            + "|(?:停止|取消|结束|终止|别再|别|不要)\\s*(?:攻击|战斗|决斗|单挑|对战|打我|pvp|pk)\\s*(?:我|吧|了)?"
            + "|(?:stop|cancel)(?:\\s+(?:attacking(?: me)?|fighting|the duel|duel|pvp))?)$", Pattern.CASE_INSENSITIVE);
    private DuelChat() {}

    static boolean addressedToBot(String message, String trigger, String account) {
        String recipient = "(?:" + Pattern.quote(trigger) + "|" + Pattern.quote(account) + ")";
        return Pattern.compile("@" + recipient + "(?![\\p{L}\\p{N}_])", Pattern.CASE_INSENSITIVE | Pattern.UNICODE_CASE)
            .matcher(message).find();
    }

    static boolean isStop(String message, String trigger, String account) {
        String command = message.strip();
        String recipient = "(?:" + Pattern.quote(trigger) + "|" + Pattern.quote(account) + ")";
        command = command.replaceFirst("(?iu)^@" + recipient + "(?![\\p{L}\\p{N}_])", "");
        return STOP.matcher(command.replaceAll("^[\\s,，:：]+|[\\s。！!]+$", "")).matches();
    }
}
