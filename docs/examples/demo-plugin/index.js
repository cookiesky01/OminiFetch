module.exports = {
  async analyze(url) {
    return [
      {
        url: 'https://example.com/demo.mp4',
        title: '插件示例视频',
        kind: 'video',
        ext: 'mp4',
        size: 1024
      }
    ]
  }
}
