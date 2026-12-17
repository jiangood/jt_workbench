from __future__ import annotations

from fastapi import APIRouter, Depends, Request

from open_admin import get_current_user, ok
from jt_workbench.services.exchange import usd_cny

router = APIRouter(prefix="/exchange", dependencies=[Depends(get_current_user)])


@router.get("/usd-cny")
def usd_cny_endpoint(request: Request, range: str = "3m"):
    return ok(usd_cny(range))
