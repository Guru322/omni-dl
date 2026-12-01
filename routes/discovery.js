'use strict';

const { load } = require('cheerio');
const express = require('express');
const { isIP } = require('node:net');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');

const exec = promisify(execFile);
const creator = 'Guru sensei';

async function upstreamText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(15000) });
  if (!response.ok) throw new Error('Upstream request failed');
  return response.text();
}

function discoveryRoutes(binary, spawnOptions) {
  const router = express.Router();
  let searchBusy = false;

  router.get('/ipsearch', async (req, res) => {
    const { ip } = req.query;
    if (typeof ip !== 'string' || !isIP(ip)) {
      return res.status(400).json({ creator, status: false, msg: 'Supply an IPv4 or IPv6 address' });
    }
    try {
      const result = JSON.parse(await upstreamText('https://ipwho.is/' + ip));
      if (!result.success || !result.ip) throw new Error('Lookup unavailable');
      res.json({ creator, result: {
        ip: result.ip, version: result.type, city: result.city, region: result.region,
        region_code: result.region_code, country: result.country_code, country_name: result.country,
        country_code: result.country_code, postal: result.postal, latitude: result.latitude,
        longitude: result.longitude, timezone: result.timezone?.id, org: result.connection?.org,
        asn: result.connection?.asn ? 'AS' + result.connection.asn : null,
      } });
    } catch {
      res.status(502).json({ creator, status: false, msg: 'IP lookup unavailable' });
    }
  });

  router.get('/news', async (_req, res) => {
    try {
      const $ = load(await upstreamText('https://feeds.feedburner.com/ndtvnews-latest'), { xml: true });
      const result = $('item').map((_, el) => ({
        title: $(el).children('title').text().trim(),
        link: $(el).children('link').text().trim(),
        description: $(el).children('description').text().trim(),
      })).get().filter(item => item.title && item.link);
      if (!result.length) throw new Error('Empty news feed');
      res.json({ creator, result });
    } catch {
      res.status(502).json({ creator, status: false, msg: 'News feed unavailable' });
    }
  });

  router.get(['/playstore', '/ytdl/ytsearch'], (req, res, next) => {
    const query = req.query.query;
    if (typeof query !== 'string' || !query.trim() || query.length > 250) {
      return res.status(400).json({ creator, status: false, msg: 'Supply a query of 1 to 250 characters' });
    }
    res.locals.query = query.trim();
    next();
  });

  router.get('/playstore', async (_req, res) => {
    try {
      const url = new URL('https://play.google.com/store/search');
      url.search = new URLSearchParams({ q: res.locals.query, c: 'apps' });
      const $ = load(await upstreamText(url));
      const results = new Map();
      for (const el of $('a[href^="/store/apps/details?id="]')) {
        const anchor = $(el);
        const card = anchor.attr('aria-label') ? anchor.parent() : anchor;
        const name = anchor.attr('aria-label') || card.find('.DdYX5').text();
        const link = new URL(anchor.attr('href'), url).href;
        if (!name || results.has(link)) continue;
        const developer = card.find('.LbQbAe, .wMUdtb').first().text();
        const rating = card.find('[aria-label^="Rated"]').first().attr('aria-label') || '';
        results.set(link, {
          creator, name, link, developer, img: card.find('img').first().attr('src') || '',
          rating, rating_Num: rating.match(/[\d.]+/)?.[0] || '',
          link_dev: developer ? 'https://play.google.com/store/apps/developer?id=' + encodeURIComponent(developer) : '',
        });
      }
      res.json(results.size ? Array.from(results.values()) : { creator, text: 'no result found' });
    } catch {
      res.status(502).json({ creator, status: false, msg: 'Play Store unavailable' });
    }
  });

  router.get('/ytdl/ytsearch', async (_req, res) => {
    if (searchBusy) return res.status(429).json({ error: 'Search busy, retry shortly' });
    searchBusy = true;
    try {
      const { stdout } = await exec(binary, [
        '--flat-playlist', '--dump-single-json', '--no-warnings', '--', 'ytsearch10:' + res.locals.query,
      ], { ...spawnOptions, timeout: 25000, killSignal: 'SIGKILL', maxBuffer: 2 * 1024 * 1024 });
      const results = JSON.parse(stdout).entries.filter(Boolean).map(video => ({
        type: 'video', title: video.title, description: video.description || '',
        url: video.webpage_url || video.url, duration: video.duration_string || '',
        views: video.view_count, author: video.channel || video.uploader || '',
      }));
      res.json({ creator: 'Guru Sensei', results });
    } catch {
      res.status(502).json({ creator, status: false, msg: 'YouTube search unavailable' });
    } finally {
      searchBusy = false;
    }
  });
  return router;
}

module.exports = discoveryRoutes;
