# magpie-MuseWork

把 MuseWork（Muse AI 的 AI 工作伙伴）接进 magpie。

## 功能

- 三种登录：从本机 MuseWork 客户端一键导入、打开 museai.im 浏览器登录、粘贴 Access Token
- 使用账号里全部可用模型，模型目录与思考档位自动同步
- 支持流式对话与图片输入
- 多账号：本机有多个账号时逐个导入，额度与并发按账号隔离
- 额度卡片与每日签到，登录态自动续期

## 安装

```bash
magpie plugin add github:baijiu666/magpie-MuseWork
```

## 使用

作为 magpie 插件加载后，在 provider 列表里选择 **MuseWork**，按提示完成登录即可。

## 自检

```bash
npm test
```

## License

MIT
