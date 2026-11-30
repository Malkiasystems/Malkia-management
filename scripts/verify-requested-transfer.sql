begin;
set local lock_timeout='4s';
set local statement_timeout='12s';
select set_config('request.jwt.claims',jsonb_build_object('sub',gen_random_uuid(),'role','authenticated','email','transfer-check@example.invalid')::text,true);
insert into users(id,email,full_name,is_active,permissions) values(auth.uid(),'transfer-check@example.invalid','Transfer check',true,'{}');
set local role authenticated;
do $check$
declare origin uuid; dest uuid; prod uuid; fixture uuid; ref_ text:='QA-REQ-'||left(gen_random_uuid()::text,8); start_qty numeric; end_qty numeric; q numeric; result jsonb; lines_ jsonb;
begin
 select id into strict prod from products where sku='SUP-001';
 select id into strict origin from stock_locations where code='1001';
 select id into strict dest from stock_locations where code='1002';
 select qty_on_hand into strict start_qty from product_locations where location_id=origin and product_id=prod;
 select qty_on_hand into strict end_qty from product_locations where location_id=dest and product_id=prod;
 q:=floor(start_qty/2)+1;
 lines_:=jsonb_build_array(jsonb_build_object('productId',prod,'qty',q,'cost',10));
 insert into stock_transfer_requests(ref,requested_by,status,from_location_id,to_location_id,lines) values(ref_,(select id from users where id<>auth.uid() and is_active limit 1),'pending',origin,dest,lines_||lines_) returning id into fixture;
 result:=approve_transfer_request(fixture,auth.uid());
 if result->>'success' is distinct from 'false' or exists(select 1 from vouchers where ref='STP-'||ref_) then raise exception 'Combined request overdrew the bin';end if;
 update stock_transfer_requests set lines=jsonb_build_array(jsonb_build_object('productId',prod,'qty',1,'cost',10)) where id=fixture;
 result:=approve_transfer_request(fixture,auth.uid());
 if result->>'success' is distinct from 'true' or (select qty_on_hand from product_locations where location_id=origin and product_id=prod)<>start_qty-1 or (select qty_on_hand from product_locations where location_id=dest and product_id=prod)<>end_qty+1 then raise exception 'Approval failed %',result;end if;
 result:=approve_transfer_request(fixture,auth.uid());
 if result->>'success' is distinct from 'false' then raise exception 'Approval replayed';end if;
end $check$;
rollback;
