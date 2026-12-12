# @commerce-primitives/fulfillment

Use `decideFulfillment` to apply a validated transition to a shipment or digital grant. A pending fulfillment can be allocated or cancelled. An allocated fulfillment can be dispatched or cancelled. A dispatched fulfillment can be marked delivered.

Each fulfillment has an order ID, a fulfillment ID and one or more positive line quantities. Physical slices identify their location. Digital grants use a null location. A line and location pair appears once per fulfillment. The default limit is 100 slices. The order service coordinates several fulfillments against the same order and stock reservation.
