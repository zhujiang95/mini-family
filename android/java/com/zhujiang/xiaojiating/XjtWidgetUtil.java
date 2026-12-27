package com.zhujiang.xiaojiating;

import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.view.View;
import android.widget.RemoteViews;

import org.json.JSONObject;

import java.io.ByteArrayOutputStream;
import java.io.File;
import java.io.FileInputStream;
import java.text.SimpleDateFormat;
import java.util.Date;
import java.util.Locale;

/**
 * 小组件共用静态工具：读缓存 JSON、天数文案、时间格式化、深链 PendingIntent、底部更新时间。
 * 奶油米色风新小组件与旧组件共用同一份 widget_data.json，工具收拢在此避免互相复制粘贴。
 */
public final class XjtWidgetUtil {

    private XjtWidgetUtil() {}

    /** JS 桥写入的数据文件（与 MainActivity.saveWidgetData 约定一致） */
    public static final String DATA_FILE = "widget_data.json";

    /** 无缓存数据（文件缺失/坏 JSON）时的占位提示 */
    public static final String PLACEHOLDER = "打开「小家庭」同步数据";

    /** 深链目标模块目录名（与 assets/www/modules 一致） */
    public static final String MOD_MEMO = "memo-todo";
    public static final String MOD_CALENDAR = "time-calendar";
    public static final String MOD_BELONGING = "belonging-mgr";

    /**
     * 读 files/widget_data.json 并解析为 JSONObject。
     * 容错：文件缺失或 JSON 损坏一律返回 null，由调用方用占位文案兜底。
     */
    public static JSONObject readData(Context context) {
        File f = new File(context.getFilesDir(), DATA_FILE);
        if (!f.exists()) return null;
        try {
            FileInputStream fis = new FileInputStream(f);
            ByteArrayOutputStream bos = new ByteArrayOutputStream();
            byte[] buf = new byte[4096];
            int n;
            while ((n = fis.read(buf)) > 0) bos.write(buf, 0, n);
            fis.close();
            return new JSONObject(bos.toString("UTF-8"));
        } catch (Exception e) {
            return null;
        }
    }

    /** 天数渲染：0→今天、1→明天、负→过 N 天、其余→N 天 */
    public static String daysText(int days) {
        if (days == 0) return "今天";
        if (days == 1) return "明天";
        if (days < 0) return "过 " + (-days) + " 天";
        return days + " 天";
    }

    /** HH:mm 格式化（pushTs 为 JS 侧 Date.now() 毫秒时间戳） */
    public static String fmtHHmm(long ts) {
        return new SimpleDateFormat("HH:mm", Locale.CHINA).format(new Date(ts));
    }

    /** 底部右侧「HH:mm 更新」；pushTs 缺失（数据缺失/损坏）时隐藏 */
    public static void setFooter(RemoteViews views, int timeId, JSONObject data) {
        long ts = data == null ? 0 : data.optLong("pushTs", 0);
        if (ts > 0) {
            views.setTextViewText(timeId, fmtHHmm(ts) + " 更新");
            views.setViewVisibility(timeId, View.VISIBLE);
        } else {
            views.setViewVisibility(timeId, View.GONE);
        }
    }

    /** 列表行间分隔线：仅相邻两行都可见时显示（行隐藏后避免孤零零一段线） */
    public static void setSeparators(RemoteViews views, int[] sepIds, boolean[] shown) {
        for (int s = 0; s < sepIds.length; s++) {
            boolean both = shown[s] && s + 1 < shown.length && shown[s + 1];
            views.setViewVisibility(sepIds[s], both ? View.VISIBLE : View.GONE);
        }
    }

    /** 列表型小组件空态：显示空态文案并隐藏全部行与分隔线 */
    public static void showListEmpty(RemoteViews views, int emptyId, String text, int[] rowIds, int[] sepIds) {
        views.setTextViewText(emptyId, text);
        views.setViewVisibility(emptyId, View.VISIBLE);
        for (int id : rowIds) views.setViewVisibility(id, View.GONE);
        for (int id : sepIds) views.setViewVisibility(id, View.GONE);
    }

    /**
     * 构建「打开主界面并深链到指定模块」的 PendingIntent：
     * open=模块目录名，arg=查询串（无 ?，如 "tab=quad" / "cat=b3" / "open=i12"）。
     * requestCode 必须全应用唯一：PendingIntent 匹配不看 extras，不同目标共用码会互相覆盖。
     */
    public static PendingIntent openMain(Context context, String open, String arg, int requestCode) {
        Intent i = new Intent(context, MainActivity.class);
        i.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK);
        if (open != null && !open.isEmpty()) {
            i.putExtra("open", open);
            if (arg != null && !arg.isEmpty()) i.putExtra("arg", arg);
        }
        return PendingIntent.getActivity(context, requestCode, i,
                PendingIntent.FLAG_IMMUTABLE | PendingIntent.FLAG_UPDATE_CURRENT);
    }
}
