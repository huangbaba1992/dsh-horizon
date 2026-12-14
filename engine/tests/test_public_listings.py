import asyncio
from datetime import datetime, timezone

import httpx

from src.models import HackerNewsConfig, RedditConfig, RedditSubredditConfig
from src.scrapers.hackernews import HackerNewsScraper
from src.scrapers.reddit import RedditScraper


def test_algolia_skips_jobs_duplicates_old_and_low_score():
    def respond(req):
        if req.url.host == 'hacker-news.firebaseio.com':
            raise httpx.ConnectError('TLS error')
        hit = dict(objectID='123', title='Example', points=180, created_at_i=1800000000)
        return httpx.Response(200, json={'hits': [
            {'_tags': ['job']}, hit, hit, dict(hit, objectID='124', points=5),
            dict(hit, objectID='125', created_at_i=1000),
        ]})

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond)) as client:
            s = HackerNewsScraper(HackerNewsConfig(enabled=True, min_score=150), client)
            result = await s.fetch(datetime.fromtimestamp(1700000000, timezone.utc))
            assert result.status == 'success'
            assert [item.id for item in result.items] == ['hackernews:story:123']
            assert result.items[0].metadata['fallback'] == 'algolia'
    asyncio.run(check())


def test_reddit_login_redirect_public_listing_and_valid_empty():
    def respond(req):
        if req.url.host == 'old.reddit.com':
            if req.url.path.startswith('/login'):
                return httpx.Response(200, text='login')
            return httpx.Response(302, headers={'Location': '/login/'})
        assert req.url.path.endswith('/hot/')
        return httpx.Response(200, text="""
            <shreddit-post id="t3_x1" subreddit-name="LocalLLaMA" score="70"
             created-timestamp="2026-12-14T00:30:00+0000" post-title="Example"
             permalink="/r/LocalLLaMA/comments/x1/example/">
             <div slot="text-body">Test text</div></shreddit-post>""")

    async def check():
        async with httpx.AsyncClient(transport=httpx.MockTransport(respond), base_url='https://old.reddit.com') as client:
            cfg = RedditSubredditConfig(subreddit='LocalLLaMA', sort='hot', min_score=60)
            s = RedditScraper(RedditConfig(enabled=True, subreddits=[cfg], fetch_comments=0), client)
            result = await s.fetch(datetime(2026, 12, 13, tzinfo=timezone.utc))
            assert result.status == 'success'
            assert result.items[0].content == 'Test text'
            assert result.items[0].metadata['score'] == 70
            empty = await s.fetch(datetime(2026, 12, 15, tzinfo=timezone.utc))
            assert empty.status == 'empty'
    asyncio.run(check())
