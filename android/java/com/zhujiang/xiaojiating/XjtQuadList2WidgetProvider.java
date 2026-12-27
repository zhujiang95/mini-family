package com.zhujiang.xiaojiating;

import android.appwidget.AppWidgetManager;
import android.content.ComponentName;
import android.content.Context;
import android.widget.RemoteViews;

/** 象限待办列表小组件：q2 紧急不重要 */
public class XjtQuadList2WidgetProvider extends XjtQuadListBase {

    @Override
    protected int quadIndex() {
        return 2;
    }

    @Override
    protected Class<?> providerClass() {
        return XjtQuadList2WidgetProvider.class;
    }

    /** JS 桥写完数据后由 MainActivity 一并调用，刷新全部实例 */
    public static void pushUpdate(Context context) {
        AppWidgetManager.getInstance(context).updateAppWidget(
                new ComponentName(context, XjtQuadList2WidgetProvider.class),
                XjtQuadListBase.buildViews(context, 2));
    }
}
