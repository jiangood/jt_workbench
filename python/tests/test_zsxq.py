from __future__ import annotations

import json

from open_admin.models import uuid7
from jt_workbench.models import ZsxqColumn, ZsxqComment, ZsxqFile, ZsxqGroup, ZsxqTopic
from jt_workbench.services import zsxq as service


def test_rich_text_and_ids():
    html = service.rich_to_html("你好 <e type=\"web\" href=\"https%3A%2F%2Fexample.com\" title=\"%E9%93%BE%E6%8E%A5\" />\n第二行")
    assert '<a href="https://example.com"' in html
    assert "链接" in html
    assert "<br/>" in html
    assert service.rich_to_html("javascript link <e href=\"javascript%3Aalert(1)\" title=\"x\" />") == "javascript link x"
    assert service.normalize_id("8.4E14") == "840000000000000"
    assert service.normalize_id("123456") == "123456"
    assert service.parse_keys('["a", "b"]') == ["a", "b"]
    assert service.parse_keys("bad") == []


def test_zsxq_read_and_manage_api(client, app):
    with app.state.session_factory() as db:
        db.add(
            ZsxqGroup(
                id="g1",
                name="测试星球",
                owner_id="1001",
                owner="星主",
                enabled=True,
            )
        )
        db.add(ZsxqColumn(id=uuid7(), column_id="c1", group_id="g1", name="专栏一", topics_count=1))
        db.add(
            ZsxqTopic(
                id="t1",
                topic_id="10001",
                group_id="g1",
                author="成员",
                author_id="2002",
                digest="普通帖子内容",
                visible=True,
                source_create_time="2026-12-01T10:00:00.000+0800",
                last_comment_time="2026-12-01T11:00:00.000+0800",
                comment_count=1,
                has_owner_comment=True,
                images=json.dumps(["zsxq-img/demo.jpg"]),
                cover="zsxq-img/demo.jpg",
            )
        )
        db.add(
            ZsxqTopic(
                id="t2",
                topic_id="10002",
                group_id="g1",
                column_id="c1",
                article_title="专栏文章",
                article_content="<p>专栏正文</p>",
                visible=True,
                source_create_time="2026-12-02T10:00:00.000+0800",
            )
        )
        db.add(
            ZsxqComment(
                id=uuid7(),
                topic_id="10001",
                comment_id="c-1",
                group_id="g1",
                author="星主",
                text="星主评论",
                source_create_time="2026-12-01T11:00:00.000+0800",
            )
        )
        db.add(
            ZsxqFile(
                id=uuid7(),
                topic_id="10001",
                group_id="g1",
                file_id="f1",
                name="报告.pdf",
                file_size=3,
                content_type="application/pdf",
            )
        )
        db.commit()

    page = client.post("/api/zsxq/page", params={"page": 1, "size": 20}).json()["data"]
    assert page["totalElements"] == 1
    assert page["content"][0]["topicId"] == "10001"
    owner_page = client.post("/api/zsxq/page", params={"page": 1, "size": 20, "ownerOnly": True}).json()["data"]
    assert owner_page["totalElements"] == 1
    search = client.post("/api/zsxq/page", params={"page": 1, "size": 20, "keyword": "普通"}).json()["data"]
    assert search["totalElements"] == 1

    stats = client.get("/api/zsxq/stats").json()["data"]
    assert stats == {"topics": 1, "groups": 1, "columns": 1}

    column = client.get("/api/zsxq/column/c1").json()["data"]
    assert column["name"] == "专栏一" and column["groupOwner"] == "星主"
    toc = client.get("/api/zsxq/column/c1/toc").json()["data"]
    assert len(toc) == 1 and toc[0]["title"] == "专栏文章"

    info = client.get("/api/zsxq/info/t1").json()["data"]
    assert info["digest"] == "普通帖子内容"

    comments = client.get("/api/zsxq/comments", params={"topicIds": ["10001"]}).json()["data"]
    assert comments["10001"][0]["author"] == "星主"
    assert comments["10001"][0]["owner"] is True

    files = client.get("/api/zsxq/files", params={"topicIds": ["10001"]}).json()["data"]
    assert files["10001"][0]["fileId"] == "f1"
    assert files["10001"][0]["stored"] is False

    groups = client.get("/api/zsxq/groups").json()["data"]
    assert groups[0]["name"] == "测试星球"
    cols = client.get("/api/zsxq/columns").json()["data"]
    assert cols[0]["columnId"] == "c1"

    assert client.post("/api/zsxq/sync-topic", json={"topicId": "10001"}).json()["data"]["status"] == "SKIPPED"
    sync = client.post("/api/zsxq/sync", json={}).json()["data"]
    assert sync["logId"]

    assert client.post("/api/zsxq/topic/delete", json={"id": "t1"}).json()["data"]["visible"] is False
    assert client.post("/api/zsxq/page", params={"page": 1, "size": 20}).json()["data"]["totalElements"] == 0

    assert client.post("/api/zsxq/group/update", json={"id": "g1", "enabled": False}).json()["success"] is True
    assert client.get("/api/zsxq/groups").json()["data"][0]["enabled"] is False

    cleared = client.post("/api/zsxq/clear", json={}).json()["data"]
    assert cleared["topics"] == 2
    assert cleared["comments"] == 1
    assert cleared["columns"] == 1
    assert cleared["files"] == 0

    assert client.post("/api/zsxq/group/delete", json={"id": "g1"}).json()["success"] is True
    assert client.get("/api/zsxq/groups").json()["data"] == []
