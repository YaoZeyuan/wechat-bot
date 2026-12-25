package local.wechatsender;

import android.accessibilityservice.AccessibilityService;
import android.graphics.Rect;
import android.content.ClipData;
import android.content.ClipboardManager;
import android.net.LocalServerSocket;
import android.net.LocalSocket;
import android.os.Bundle;
import android.view.accessibility.AccessibilityEvent;
import android.view.accessibility.AccessibilityNodeInfo;
import java.io.*;
import java.nio.charset.StandardCharsets;
import java.util.*;
import java.util.function.Predicate;
import org.json.JSONObject;

public final class Bridge extends AccessibilityService {
    private static final String WECHAT = "com.tencent.mm";
    private static LocalServerSocket currentListener;
    private static volatile Bridge activeBridge;
    private String preparedTarget;
    private String preparedOriginalName = "";

    @Override protected void onServiceConnected() {
        android.accessibilityservice.AccessibilityServiceInfo info = getServiceInfo();
        info.flags |= android.accessibilityservice.AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS;
        setServiceInfo(info);
        synchronized (Bridge.class) {
            activeBridge = this;
            if (currentListener != null) {
                android.util.Log.i("WeChatSender", "无障碍服务已重连，继续使用现有 USB 监听");
                return;
            }
            try {
                LocalServerSocket socket = new LocalServerSocket("wechat_sender");
                currentListener = socket;
                new Thread(() -> serve(socket), "sender-usb").start();
                android.util.Log.i("WeChatSender", "USB 监听已启动");
            } catch (IOException error) {
                android.util.Log.e("WeChatSender", "无法启动 USB 服务", error);
            }
        }
    }

    private static void serve(LocalServerSocket socket) {
        while (true) {
            LocalSocket client;
            try { client = socket.accept(); }
            catch (IOException closed) { return; }
            try (LocalSocket peer = client) {
                if (peer.getPeerCredentials().getUid() != 2000) continue;
                peer.setSoTimeout(5000);
                BufferedReader reader = new BufferedReader(new InputStreamReader(peer.getInputStream(), StandardCharsets.UTF_8));
                PrintWriter writer = new PrintWriter(new OutputStreamWriter(peer.getOutputStream(), StandardCharsets.UTF_8), true);
                boolean[] clicked = {false};
                try {
                    String line = reader.readLine();
                    if (line == null) continue;
                    JSONObject request = new JSONObject(line);
                    Bridge bridge = activeBridge;
                    if (bridge == null) throw new IOException("手机无障碍服务尚未连接");
                    JSONObject response = bridge.execute(request, clicked, reader, writer);
                    writer.println(response.put("ok", true));
                } catch (Exception error) {
                    writer.println(new JSONObject().put("ok", false).put("uncertain", clicked[0])
                        .put("error", String.valueOf(error.getMessage())));
                }
            } catch (Exception error) {
                android.util.Log.w("WeChatSender", "USB 请求结束", error);
            }
        }
    }

    private JSONObject execute(JSONObject request, boolean[] clicked, BufferedReader reader, PrintWriter writer) throws Exception {
        String action = request.getString("action");
        if (action.equals("status")) {
            AccessibilityNodeInfo root = getRootInActiveWindow();
            Rect bounds = new Rect();
            if (root != null) root.getBoundsInScreen(bounds);
            JSONObject status = new JSONObject().put("nodes", nodes().size())
                .put("root_package", root == null ? JSONObject.NULL : value(root.getPackageName()).toString())
                .put("root_children", root == null ? 0 : root.getChildCount())
                .put("root_bounds", bounds.toShortString())
                .put("interactive_windows", getWindows().size());
            android.util.Log.i("WeChatSender", "控件诊断 " + status);
            return status;
        }
        if (action.equals("share_status")) {
            return new JSONObject().put("ready", !matching(named("最近聊天")).isEmpty())
                .put("sent_confirmation", sentConfirmation() != null);
        }
        if (action.equals("restore_chat_home")) {
            preparedTarget = null;
            return new JSONObject().put("back_count", returnToHome());
        }
        String target = request.getString("target");
        if (action.equals("share")) return shareAsset(request, target, clicked);
        if (action.equals("prepare")) {
            preparedTarget = null;
            preparedOriginalName = "";
            if (!inChat(target)) {
                locate(target, request.optBoolean("group"));
                if (request.optBoolean("group")) preparedOriginalName = request.optString("original_name");
            }
            preparedTarget = target;
            // The folded list can remain in the accessibility tree while the chat slides in.
            for (int attempt = 0; attempt < 7; attempt++) {
                if (attempt > 0) Thread.sleep(250);
                if (chatReady(target)) return new JSONObject();
            }
            List<AccessibilityNodeInfo> page = nodes();
            throw new IOException("会话校验失败，标题匹配数 " + titles(page, target)
                + "，可编辑控件数 " + page.stream().filter(AccessibilityNodeInfo::isEditable).count());
        }
        boolean mentioning = action.equals("mention_text");
        require(action.equals("text") || mentioning, "未知操作");
        require(chatReady(target), "当前会话标题未匹配");
        AccessibilityNodeInfo input = unique(n -> n.isEditable(), "聊天输入框");
        clearDraft(input);
        String text = request.getString("text");
        boolean dryRun = request.getBoolean("dry_run");
        if (mentioning) {
            org.json.JSONArray mentions = request.getJSONArray("mentions");
            require(mentions.length() > 0 && mentions.length() <= 10, "@成员数量无效");
            String position = request.optString("mention_position", "end");
            require(position.equals("start") || position.equals("end"), "@位置无效");
            if (position.equals("end")) writeText(input, text + "\n");
            for (int i = 0; i < mentions.length(); i++) {
                JSONObject member = mentions.getJSONObject(i);
                addMention(target, member.getString("group_nickname"), member.getString("username"), member.isNull("remark") ? "" : member.optString("remark"), request.optBoolean("mention_progress"), reader, writer);
            }
            input = unique(AccessibilityNodeInfo::isEditable, "聊天输入框");
            if (position.equals("end")) {
                text = value(input.getText()).toString();
            } else {
                String prefix = value(input.getText()).toString();
                Bundle cursor = new Bundle();
                cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, prefix.length());
                cursor.putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, prefix.length());
                if (!input.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, cursor)) {
                    android.util.Log.i("WeChatSender", "微信未接受光标定位，使用选中 @成员后的光标");
                }
                paste(input, text);
                text = prefix + text;
            }
        } else {
            writeText(input, text);
        }
        if (dryRun) {
            setText(unique(n -> n.isEditable(), "聊天输入框"), "");
        } else {
            require(chatReady(target), "发送前会话标题未匹配");
            AccessibilityNodeInfo send = unique(named("发送"), "发送按钮");
            clicked[0] = true;
            click(send);
            for (int attempt = 0; attempt < 5; attempt++) {
                pause();
                if (chatReady(target) && matching(n -> n.isEditable()
                        && (n.isShowingHintText() || value(n.getText()).length() == 0)).size() == 1) {
                    return new JSONObject();
                }
            }
            throw new IOException("已点击发送，但未确认目标会话的输入框清空");
        }
        return new JSONObject();
    }

    private void paste(AccessibilityNodeInfo input, String text) throws Exception {
        ClipboardManager clipboard = getSystemService(ClipboardManager.class);
        clipboard.setPrimaryClip(ClipData.newPlainText("Sender", text));
        require(input.performAction(AccessibilityNodeInfo.ACTION_PASTE), "无法粘贴到微信输入框");
        pause();
    }

    private void addMention(String target, String nickname, String username, String remark, boolean progress, BufferedReader reader, PrintWriter writer) throws Exception {
        require(chatReady(target), "@成员前会话标题未匹配");
        AccessibilityNodeInfo input = unique(AccessibilityNodeInfo::isEditable, "聊天输入框");
        String before = input.isShowingHintText() ? "" : value(input.getText()).toString();
        click(input);
        paste(input, "@");
        for (int attempt = 0; attempt < 3 && mentionSearchFields().isEmpty()
                && matching(named("选择提醒的人")).isEmpty(); attempt++) pause();
        if (mentionSearchFields().isEmpty() && matching(named("选择提醒的人")).isEmpty()) {
            throw new IOException("微信未打开 @成员选择器；目标成员：" + nickname
                + "；微信可见节点数：" + nodes().size() + "；页面控件：" + pageShape(target));
        }
        List<AccessibilityNodeInfo> search = matching(AccessibilityNodeInfo::isEditable);
        if (search.isEmpty()) {
            click(unique(named("搜索"), "@成员搜索入口"));
            pause();
        }
        Map<String, String> names = new LinkedHashMap<>();
        names.put(nickname, "群昵称");
        if (!remark.isEmpty()) names.putIfAbsent(remark, "备注");
        names.putIfAbsent(username, "微信昵称");
        List<AccessibilityNodeInfo> candidates = new ArrayList<>();
        for (Map.Entry<String, String> entry : names.entrySet()) {
            candidates = mentionRows(entry.getKey(), entry.getValue(), names.keySet(), progress, reader, writer);
            if (!candidates.isEmpty()) break;
        }
        require(!candidates.isEmpty(), "未找到匹配的 @成员：" + nickname + " / " + username);
        AccessibilityNodeInfo row = candidates.get(0);
        click(row);
        pause();
        String after = "";
        boolean returned = false;
        for (int attempt = 0; attempt < 4; attempt++) {
            if (chatReady(target)) {
                returned = true;
                after = value(unique(AccessibilityNodeInfo::isEditable, "聊天输入框").getText()).toString();
                if (after.startsWith(before + "@") && after.length() > before.length() + 1) return;
            }
            pause();
        }
        require(returned, "@成员选择后未返回目标群；页面控件：" + pageShape(target));
        throw new IOException("@成员未写入输入框；匹配并点击了「" + nickname
            + "」，选择器已关闭，输入框末尾是否仍为裸 @：" + after.endsWith("@"));
    }

    private List<AccessibilityNodeInfo> mentionRows(String name, String label, Set<String> names, boolean progress, BufferedReader reader, PrintWriter writer) throws Exception {
        List<AccessibilityNodeInfo> fields = mentionSearchFields();
        AccessibilityNodeInfo search = fields.size() == 1 ? fields.get(0)
            : unique(AccessibilityNodeInfo::isEditable, "@成员搜索框");
        setText(search, name);
        Set<AccessibilityNodeInfo> rows = new LinkedHashSet<>();
        Set<AccessibilityNodeInfo> exactRows = new LinkedHashSet<>();
        for (AccessibilityNodeInfo node : matching(n -> !n.isEditable() && names.stream().anyMatch(alias -> named(alias).test(n)))) {
            AccessibilityNodeInfo row = clickable(node);
            if (row != null && !row.isEditable()) {
                rows.add(row);
                if (named(name).test(node)) exactRows.add(row);
            }
        }
        if (progress) {
            writer.println(new JSONObject().put("progress", "@成员搜索：" + label + "「" + name
                + "」，输入值精确匹配 " + exactRows.size() + " 条，其他名称匹配 "
                + (rows.size() - exactRows.size()) + " 条"));
            require("ack".equals(reader.readLine()), "@成员搜索截图确认超时");
        }
        return new ArrayList<>(exactRows.isEmpty() ? rows : exactRows);
    }

    private List<AccessibilityNodeInfo> mentionSearchFields() {
        return matching(n -> n.isEditable() && "com.tencent.mm:id/k13".equals(n.getViewIdResourceName()));
    }

    private static boolean containsLabel(AccessibilityNodeInfo node, String label) {
        if (named(label).test(node)) return true;
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null && containsLabel(child, label)) return true;
        }
        return false;
    }

    private JSONObject shareAsset(JSONObject request, String target, boolean[] clicked) throws Exception {
        require(!matching(named("最近聊天")).isEmpty(), "未确认微信分享会话选择页");
        String kind = request.getString("kind");
        boolean image = kind.equals("image");
        boolean file = kind.equals("file");
        String content = kind.equals("text") ? request.getString("text") : request.optString("filename");
        Predicate<AccessibilityNodeInfo> contentMatch = file
            ? n -> named(content).test(n) || truncatedFilename(value(n.getText()).toString(), content)
            : named(content);
        Rect recent = new Rect();
        unique(named("最近聊天"), "最近聊天分区").getBoundsInScreen(recent);
        List<AccessibilityNodeInfo> rows = shareRows(target, recent.bottom);
        String source = "最近聊天";
        if (!rows.isEmpty()) rows = stableShareRows(target, recent.bottom, rows);
        if (rows.isEmpty() && request.optBoolean("group")) {
            List<AccessibilityNodeInfo> folded = shareRows("折叠的聊天", recent.bottom);
            if (folded.size() == 1) {
                click(folded.get(0), "分享折叠入口");
                pause();
                source = "折叠列表";
                rows = stableShareRows(target, 0, shareRows(target, 0));
                if (rows.isEmpty()) {
                    require(performGlobalAction(GLOBAL_ACTION_BACK), "无法退出折叠列表");
                    pause();
                }
            }
        }
        if (rows.isEmpty()) {
            List<AccessibilityNodeInfo> inputs = matching(AccessibilityNodeInfo::isEditable);
            if (inputs.isEmpty()) {
                click(unique(named("搜索"), "微信分享搜索入口"), "分享搜索入口");
                pause();
            }
            AccessibilityNodeInfo query = unique(AccessibilityNodeInfo::isEditable, "微信分享搜索框");
            setText(query, target);
            Rect bounds = new Rect();
            query.getBoundsInScreen(bounds);
            source = "搜索结果";
            rows = stableShareRows(target, bounds.bottom, shareRows(target, bounds.bottom));
        }
        require(rows.size() == 1, "分享会话匹配数为 " + rows.size() + "，请确认手机备注唯一且可搜索");
        click(rows.get(0), "分享" + source + "会话");
        pause();
        AccessibilityNodeInfo send;
        try {
            List<AccessibilityNodeInfo> buttons = matching(named("发送"));
            for (int attempt = 0; attempt < 5 && buttons.isEmpty(); attempt++) {
                pause();
                buttons = matching(named("发送"));
            }
            require(buttons.size() == 1, "分享确认发送按钮匹配数为 " + buttons.size()
                + "，微信可见节点 " + nodes().size());
            send = buttons.get(0);
            Rect button = new Rect();
            send.getBoundsInScreen(button);
            java.util.regex.Pattern groupLabel = java.util.regex.Pattern.compile(
                java.util.regex.Pattern.quote(target) + "\\s*[（(]\\d+人[）)]");
            boolean group = request.optBoolean("group");
            require(matching(n -> lowerSheet(n, button) && (named(target).test(n)
                || (group && (groupLabel.matcher(value(n.getText())).matches()
                    || groupLabel.matcher(value(n.getContentDescription())).matches())))).size() == 1,
                "分享确认页未核对到唯一收件人");
            if (request.getBoolean("dry_run")) {
                click(unique(named("取消"), "取消分享按钮"), "分享演练取消按钮");
                return new JSONObject();
            }
        } catch (Exception error) {
            List<AccessibilityNodeInfo> cancel = matching(named("取消"));
            if (cancel.size() == 1) {
                try { click(cancel.get(0)); } catch (IOException ignored) {}
            }
            throw error;
        }
        clicked[0] = true;
        click(send, "分享发送按钮");
        for (int attempt = 0; attempt < 8; attempt++) {
        pause();
            AccessibilityNodeInfo stay = sentConfirmation();
            if (stay != null) {
                try { click(stay); }
                catch (IOException error) { android.util.Log.w("WeChatSender", "发送已确认，未能关闭成功提示", error); }
                return new JSONObject();
            }
            if (matching(named("最近聊天")).isEmpty()
                && !matching(AccessibilityNodeInfo::isEditable).isEmpty()
                && !matching(image ? named("图片") : contentMatch).isEmpty()) {
                return new JSONObject();
            }
        }
        throw new IOException("已点击分享发送，但未核对到消息，请在会话中确认");
    }

    private AccessibilityNodeInfo sentConfirmation() {
        List<AccessibilityNodeInfo> stay = matching(named("留在微信"));
        return stay.size() == 1 && !matching(named("已发送")).isEmpty() ? stay.get(0) : null;
    }
    private static boolean truncatedFilename(String shown, String filename) {
        String[] parts = shown.split("\\.\\.\\.|…", -1);
        return parts.length == 2 && parts[0].length() >= 4 && parts[1].length() >= 4
            && filename.length() > parts[0].length() + parts[1].length()
            && filename.startsWith(parts[0]) && filename.endsWith(parts[1]);
    }
    // Re-read the exact recipient. A recycled search row may still advertise ACTION_CLICK.
    // Stop on ambiguity, and never retry the actual Send action.
    private List<AccessibilityNodeInfo> stableShareRows(String target, int minTop,
            List<AccessibilityNodeInfo> rows) throws Exception {
        Rect previous = new Rect();
        for (int attempt = 0; attempt < 8; attempt++) {
            if (rows.size() > 1) return rows;
            if (rows.size() == 1) rows.get(0).getBoundsInScreen(previous);
            Thread.sleep(225);
            List<AccessibilityNodeInfo> next = shareRows(target, minTop);
            if (next.size() > 1) return next;
            if (rows.size() == 1 && next.size() == 1 && rows.get(0).equals(next.get(0))) {
                AccessibilityNodeInfo fresh = next.get(0);
                Rect bounds = new Rect();
                fresh.getBoundsInScreen(bounds);
                if (fresh.isEnabled() && bounds.equals(previous) && !bounds.isEmpty()) return next;
            }
            rows = next;
        }
        require(rows.isEmpty(), "分享会话列表仍在刷新，未选择收件人");
        return rows;
    }

    private List<AccessibilityNodeInfo> shareRows(String target, int minTop) {
        List<AccessibilityNodeInfo> rows = new ArrayList<>();
        for (AccessibilityNodeInfo node : matching(n -> !n.isEditable() && target.contentEquals(value(n.getText())))) {
            Rect label = new Rect();
            node.getBoundsInScreen(label);
            if (label.top < minTop) continue;
            AccessibilityNodeInfo row = clickable(node);
            if (row == null || row.isEditable()) continue;
            Rect bounds = new Rect();
            row.getBoundsInScreen(bounds);
            boolean duplicate = false;
            for (AccessibilityNodeInfo prior : rows) {
                Rect other = new Rect();
                prior.getBoundsInScreen(other);
                if (Math.abs(bounds.centerY() - other.centerY()) < Math.min(bounds.height(), other.height()) / 3) {
                    duplicate = true;
                    break;
                }
            }
            if (!duplicate) rows.add(row);
        }
        return rows;
    }

    private boolean lowerSheet(AccessibilityNodeInfo node, Rect button) {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        return bounds.centerY() > getResources().getDisplayMetrics().heightPixels / 2
            && bounds.bottom < button.top;
    }

    private int returnToHome() throws Exception {
        int attempts = 0;
        while (attempts < 5 && !home()) {
            if (nodes().isEmpty()) {
                AccessibilityNodeInfo root = getRootInActiveWindow();
                throw new IOException("无障碍未读到前台微信控件；根节点应用："
                    + (root == null ? "无" : value(root.getPackageName()))
                    + "；可见窗口数：" + getWindows().size());
            }
            require(performGlobalAction(GLOBAL_ACTION_BACK), "无法返回聊天首页");
            attempts++;
        pause();
        }
        require(home(), "无法确认聊天首页");
        return attempts;
    }

    private void locate(String target, boolean group) throws Exception {
        returnToHome();
        List<AccessibilityNodeInfo> direct = conversationRows(target);
        require(direct.size() <= 1, "首页有多个同名会话");
        if (direct.size() == 1) {
            click(direct.get(0), "首页会话");
            pause();
            return;
        }
        List<AccessibilityNodeInfo> folded = matching(named("折叠的聊天"));
        if (folded.size() == 1) {
            click(folded.get(0), "首页折叠入口");
            pause();
            List<AccessibilityNodeInfo> groups = conversationRows(target);
            for (int attempt = 0; attempt < 5 && groups.isEmpty(); attempt++) {
                Thread.sleep(250);
                groups = conversationRows(target);
            }
            require(groups.size() <= 1, "折叠列表有多个同名会话");
            if (groups.size() == 1) {
                click(groups.get(0), "折叠会话");
                pause();
                return;
            }
            require(performGlobalAction(GLOBAL_ACTION_BACK), "无法退出折叠列表");
            pause();
            require(home(), "无法返回聊天首页");
        }
        click(unique(named("搜索"), "首页搜索入口"), "首页搜索入口");
        pause();
        setText(unique(n -> n.isEditable(), "搜索输入框"), target);
        pause();
        List<AccessibilityNodeInfo> results = group ? groupSearchRows(target) : conversationRows(target);
        for (int attempt = 0; group && results.isEmpty() && attempt < 4; attempt++) {
        pause();
            results = groupSearchRows(target);
        }
        if (group) require(results.size() == 1, "搜索页本地群聊匹配数为 " + results.size());
        require(results.size() == 1, "目标会话匹配数为 " + results.size());
        click(results.get(0), "搜索结果");
        pause();
    }

    private List<AccessibilityNodeInfo> groupSearchRows(String target) throws Exception {
        Rect search = new Rect();
        List<AccessibilityNodeInfo> inputs = matching(n -> n.isEditable() && named(target).test(n));
        if (inputs.size() != 1) return new ArrayList<>();
        inputs.get(0).getBoundsInScreen(search);
        int bottom = getResources().getDisplayMetrics().heightPixels;
        for (AccessibilityNodeInfo node : matching(n -> named("搜索网络结果").test(n)
                || named("聊天记录").test(n) || named("联系人").test(n)
                || named("公众号").test(n) || named("搜一搜").test(n))) {
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            if (bounds.top >= search.bottom) bottom = Math.min(bottom, bounds.top);
        }
        final int sectionBottom = bottom;
        java.util.regex.Pattern title = java.util.regex.Pattern.compile(
            java.util.regex.Pattern.quote(target) + "(?:\\s*[（(]\\d+[）)])?[\\s\\p{Cf}\\uFFFC]*");
        Set<AccessibilityNodeInfo> rows = new LinkedHashSet<>();
        for (AccessibilityNodeInfo node : matching(n -> !n.isEditable()
                && (title.matcher(value(n.getText())).matches()
                    || title.matcher(value(n.getContentDescription())).matches()))) {
            AccessibilityNodeInfo row = clickable(node);
            if (row == null || row.isEditable() || isWebSearch(row)) continue;
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            if (bounds.top >= search.bottom && bounds.bottom <= sectionBottom) rows.add(row);
        }
        return new ArrayList<>(rows);
    }

    private boolean home() {
        return !matching(named("通讯录")).isEmpty() && !matching(named("搜索")).isEmpty();
    }

    private List<AccessibilityNodeInfo> conversationRows(String target) {
        Set<AccessibilityNodeInfo> rows = new LinkedHashSet<>();
        for (AccessibilityNodeInfo node : matching(n -> !n.isEditable() && named(target).test(n))) {
            AccessibilityNodeInfo row = clickable(node);
            if (row != null && !row.isEditable() && !isWebSearch(row)) rows.add(row);
        }
        return new ArrayList<>(rows);
    }

    private boolean isWebSearch(AccessibilityNodeInfo row) {
        List<AccessibilityNodeInfo> descendants = new ArrayList<>();
        collect(row, descendants);
        for (AccessibilityNodeInfo node : descendants) {
            String label = value(node.getText()) + " " + value(node.getContentDescription());
            if (label.contains("搜一搜") || label.contains("网页搜索") || label.contains("搜索网络")) return true;
        }
        return false;
    }

    private long titles(List<AccessibilityNodeInfo> page, String name) {
        int screenHeight = getResources().getDisplayMetrics().heightPixels;
        java.util.regex.Pattern groupTitle = java.util.regex.Pattern.compile(
            java.util.regex.Pattern.quote(name) + "(?:\\s*[（(]\\d+[）)])?[\\s\\p{Cf}\\uFFFC]*");
        return page.stream().filter(n -> {
            // In a folded chat these are rows from the list underneath the chat, not its title.
            String id = n.getViewIdResourceName();
            if ("com.tencent.mm:id/cj0".equals(id) || "com.tencent.mm:id/kbq".equals(id)) return false;
            Rect bounds = new Rect();
            n.getBoundsInScreen(bounds);
            return !n.isEditable() && bounds.top >= 0 && bounds.top < screenHeight * .15
                && (named(name).test(n) || groupTitle.matcher(value(n.getText())).matches()
                    || groupTitle.matcher(value(n.getContentDescription())).matches());
        }).count();
    }

    private boolean chatReady(String target) {
        List<AccessibilityNodeInfo> page = nodes();
        if (page.stream().filter(AccessibilityNodeInfo::isEditable).count() != 1) return false;
        long matched = titles(page, target);
        if (matched > 0) return matched == 1;
        if (page.stream().filter(n -> n.isEditable() && "com.tencent.mm:id/bkk".equals(n.getViewIdResourceName())).count() != 1
                || page.stream().filter(n -> "com.tencent.mm:id/fq".equals(n.getViewIdResourceName())
                    && named("聊天信息").test(n)).count() != 1) return false;
        if (target.equals(preparedTarget) && !preparedOriginalName.isEmpty()
                && page.stream().filter(n -> "com.tencent.mm:id/nqs".equals(n.getViewIdResourceName())
                    && named(preparedOriginalName).test(n)).count() == 1) return true;
        return "文件传输助手".equals(target) && target.equals(preparedTarget);
    }
    private boolean inChat(String name) {
        List<AccessibilityNodeInfo> page = nodes();
        return titles(page, name) == 1 && page.stream().filter(AccessibilityNodeInfo::isEditable).count() == 1;
    }

    private String pageShape(String target) {
        Set<String> markers = new LinkedHashSet<>();
        Set<String> header = new LinkedHashSet<>();
        int headerBottom = getResources().getDisplayMetrics().heightPixels * 15 / 100;
        for (AccessibilityNodeInfo node : nodes()) {
            boolean nameMatch = value(node.getText()).toString().contains(target)
                || value(node.getContentDescription()).toString().contains(target);
            String type = value(node.getClassName()).toString();
            Rect bounds = new Rect();
            node.getBoundsInScreen(bounds);
            CharSequence text = value(node.getText());
            CharSequence description = value(node.getContentDescription());
            if (!node.isEditable() && !bounds.isEmpty() && bounds.top >= 0 && bounds.top < headerBottom
                    && (text.length() > 0 || description.length() > 0) && header.size() < 12) {
                header.add(type + "/" + node.getViewIdResourceName() + "/" + bounds.toShortString()
                    + "/文本=" + diagnosticLabel(text) + "/描述=" + diagnosticLabel(description));
            }
            if (nameMatch || node.isEditable() || type.endsWith("EditText")) {
                markers.add((nameMatch ? "目标" : "输入") + "/" + type + "/"
                    + node.getViewIdResourceName() + "/y=" + bounds.top);
            }
        }
        return String.join(", ", markers) + "；顶部候选节点：" + (header.isEmpty() ? "无" : String.join(" | ", header));
    }

    private static String diagnosticLabel(CharSequence value) {
        String label = value.toString();
        return JSONObject.quote(label.substring(0, Math.min(100, label.length())))
            .replace("\uFFFC", "\\uFFFC").replace("\u200B", "\\u200B")
            .replace("\uFE0F", "\\uFE0F");
    }

    private List<AccessibilityNodeInfo> nodes() {
        AccessibilityNodeInfo root = getRootInActiveWindow();
        List<AccessibilityNodeInfo> result = new ArrayList<>();
        if (root != null && WECHAT.contentEquals(value(root.getPackageName()))) collect(root, result);
        if (result.isEmpty()) {
            for (android.view.accessibility.AccessibilityWindowInfo window : getWindows()) {
                if (!window.isFocused() || window.getType() != android.view.accessibility.AccessibilityWindowInfo.TYPE_APPLICATION) continue;
                AccessibilityNodeInfo candidate = window.getRoot();
                if (candidate != null && WECHAT.contentEquals(value(candidate.getPackageName()))) {
                    collect(candidate, result);
                    break;
                }
            }
        }
        return result;
    }

    private void collect(AccessibilityNodeInfo node, List<AccessibilityNodeInfo> result) {
        Rect bounds = new Rect();
        node.getBoundsInScreen(bounds);
        if (node.isVisibleToUser() && !bounds.isEmpty()) result.add(node);
        for (int i = 0; i < node.getChildCount(); i++) {
            AccessibilityNodeInfo child = node.getChild(i);
            if (child != null) collect(child, result);
        }
    }

    private List<AccessibilityNodeInfo> matching(Predicate<AccessibilityNodeInfo> predicate) {
        List<AccessibilityNodeInfo> result = new ArrayList<>();
        for (AccessibilityNodeInfo node : nodes()) if (predicate.test(node)) result.add(node);
        return result;
    }

    private AccessibilityNodeInfo unique(Predicate<AccessibilityNodeInfo> predicate, String label) throws IOException {
        List<AccessibilityNodeInfo> result = matching(predicate);
        require(result.size() == 1, label + "匹配数为 " + result.size());
        return result.get(0);
    }

    private static Predicate<AccessibilityNodeInfo> named(String label) {
        return n -> label.contentEquals(value(n.getText())) || label.contentEquals(value(n.getContentDescription()));
    }

    private static CharSequence value(CharSequence value) { return value == null ? "" : value; }

    private static AccessibilityNodeInfo clickable(AccessibilityNodeInfo node) {
        while (node != null && !node.isClickable()) node = node.getParent();
        return node;
    }

    private static void click(AccessibilityNodeInfo node) throws IOException {
        click(node, "控件");
    }

    private static void click(AccessibilityNodeInfo node, String label) throws IOException {
        node = clickable(node);
        require(node != null && node.performAction(AccessibilityNodeInfo.ACTION_CLICK), label + "无法点击");
    }

    private static void clearDraft(AccessibilityNodeInfo input) throws Exception {
        if (!input.isShowingHintText() && value(input.getText()).length() > 0) {
            setText(input, "");
        }
    }
    private static void setText(AccessibilityNodeInfo node, String text) throws Exception {
        writeText(node, text);
        require(node.refresh() && (text.contentEquals(value(node.getText())) ||
            (text.isEmpty() && node.isShowingHintText())), "输入框文本未通过校验");
    }

    private static void writeText(AccessibilityNodeInfo node, String text) throws Exception {
        Bundle args = new Bundle();
        args.putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text);
        require(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args), "无法写入文本");
        pause();
    }

    private static void require(boolean condition, String message) throws IOException {
        if (!condition) throw new IOException(message);
    }

    private static void pause() throws InterruptedException { Thread.sleep(650); }
    @Override public void onAccessibilityEvent(AccessibilityEvent event) {}
    @Override public void onInterrupt() {}
    @Override public void onDestroy() {
        synchronized (Bridge.class) {
            if (activeBridge == this) activeBridge = null;
        }
        super.onDestroy();
    }
}
