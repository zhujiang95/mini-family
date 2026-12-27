package com.zhujiang.xiaojiating;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.widget.RemoteViews;

/** 象限待办列表小组件：q3 不紧急不重要 */
public class XjtQuadList3WidgetProvider extends XjtQuadListBase {

    @Override
    protected int quadIndex() {
        return 3;
    }

    @Override
    protected Class<?> providerClass() {
        return XjtQuadList3WidgetProvider.class;
    }

    /** JS 桥写完数据后由 MainActivity 一并调用，刷新全部实例 */
    public static void pushUpdate(Context context) {
        AppWidgetManager.getInstance(context).updateAppWidget(
                new ComponentName(context, XjtQuadList3WidgetProvider.class),
                XjtQuadListBase.buildViews(context, 3));
    }
}
