
CC ?= cc
CFLAGS ?= -O2 -Wall -Wextra
SRC := shim.c
OUT ?= neuronpool-shim
AGENT_REL ?= neuronpool-darwin-arm64

.PHONY: all clean

all: $(OUT)

$(OUT): $(SRC)
	$(CC) $(CFLAGS) -DAGENT_REL=\"$(AGENT_REL)\" -o $@ $(SRC)

clean:
	rm -f $(OUT)
