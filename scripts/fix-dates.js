#!/usr/bin/env node
const fs = require('fs');
const path = require('path');

// 改成你的实际文章目录（递归扫描所有 index.md）
const CONTENT_DIR = './content';

function walk(dir) {
  fs.readdirSync(dir).forEach(file => {
    const fullPath = path.join(dir, file);
    if (fs.statSync(fullPath).isDirectory()) {
      walk(fullPath);
    } else if (file === 'index.md' || file.endsWith('.md')) {
      // 跳过 _index.md（栏目页，不是文章）和 about 等单页
      if (file.startsWith('_')) return;
      fixDate(fullPath);
    }
  });
}

function fixDate(filePath) {
  let content = fs.readFileSync(filePath, 'utf8');
  const stats = fs.statSync(filePath);
  const mtime = stats.mtime.toISOString().substring(0, 10);

  if (/^lastmod:/m.test(content)) {
    // 已有 lastmod：刷新为文件修改时间
    content = content.replace(/^lastmod:.*$/m, `lastmod: ${mtime}`);
    fs.writeFileSync(filePath, content);
    console.log(`🔄 刷新 lastmod: ${path.relative('./content', filePath)}`);
  } else if (/^(date:.*$)/m.test(content)) {
    content = content.replace(/^(date:.*$)/m, `$1\nlastmod: ${mtime}`);
    fs.writeFileSync(filePath, content);
    console.log(`✅ 补充 lastmod: ${path.relative('./content', filePath)}`);
  } else {
    console.log(`⏭️  无 front-matter date，跳过: ${path.relative('./content', filePath)}`);
  }
}

walk(CONTENT_DIR);
console.log('完成');
