use tauri::{
    menu::{AboutMetadata, Menu, SubmenuBuilder, HELP_SUBMENU_ID, WINDOW_SUBMENU_ID},
    AppHandle,
};

pub(super) fn build(app: &AppHandle) -> tauri::Result<Menu<tauri::Wry>> {
    let package = app.package_info();
    let name = &package.name;
    let about = AboutMetadata {
        name: Some(name.clone()),
        version: Some(package.version.to_string()),
        copyright: app.config().bundle.copyright.clone(),
        ..Default::default()
    };
    let application = SubmenuBuilder::new(app, name)
        .about_with_text(format!("关于 {name}"), Some(about))
        .separator()
        .services_with_text("服务")
        .separator()
        .hide_with_text(format!("隐藏 {name}"))
        .hide_others_with_text("隐藏其他")
        .separator()
        .quit_with_text(format!("退出 {name}"))
        .build()?;
    let file = SubmenuBuilder::new(app, "文件")
        .close_window_with_text("关闭窗口")
        .build()?;
    let edit = SubmenuBuilder::new(app, "编辑")
        .undo_with_text("撤销")
        .redo_with_text("重做")
        .separator()
        .cut_with_text("剪切")
        .copy_with_text("拷贝")
        .paste_with_text("粘贴")
        .select_all_with_text("全选")
        .build()?;
    let view = SubmenuBuilder::new(app, "显示")
        .fullscreen_with_text("切换全屏幕")
        .build()?;

    // 保留系统菜单标识，让 macOS 继续管理窗口列表和帮助搜索。
    let window = SubmenuBuilder::with_id(app, WINDOW_SUBMENU_ID, "窗口")
        .minimize_with_text("最小化")
        .maximize_with_text("缩放")
        .separator()
        .close_window_with_text("关闭窗口")
        .build()?;
    let help = SubmenuBuilder::with_id(app, HELP_SUBMENU_ID, "帮助").build()?;
    Menu::with_items(app, &[&application, &file, &edit, &view, &window, &help])
}
