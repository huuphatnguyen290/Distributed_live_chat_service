# Consistent hashing

The application maps each channel to one of 64 logical partitions using a stable SHA-256 hash and a fixed divisor. Each logical partition has a durable ingress subject. Changing worker capacity preserves the partition IDs and their retained messages.

Workers are placed around a ring using 128 virtual points per worker by default. Each point hashes the worker and replica index. A weighted worker has more points. Looking up a partition means hashing it and binary-searching for the first ring point at or clockwise from its position. Lookup takes O(log v) comparisons for v virtual points. A membership change rebuilds and sorts the ring.

When a worker joins, it captures ranges previously assigned to its clockwise neighbours. The other ranges keep their owners. Across the whole keyspace, replacing a divisor of four with five redistributes most keys because the two remainders generally differ. Multiple points per worker distribute ownership around the keyspace and narrow the impact of any single large gap.

Channel counts measure key distribution. Message volume can be skewed by a handful of hot channels, so consumer lag and message rate per partition are needed to evaluate worker load.
