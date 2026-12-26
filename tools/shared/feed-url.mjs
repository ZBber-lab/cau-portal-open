// 校新闻网列出裸文件名，同名文章可能分属不同栏目。只补读取路径，不改抓取键。
export function feedUrl(feed, url) {
  if (!feed.column_path || !/^[0-9a-f]{20,}\.htm$/i.test(url)) return url;
  const folder = String(feed.column_path).replace(/^\/+|\/+$/g, '');
  return folder ? '/' + folder + '/' + url : url;
}
