/**
 * Program IDL in camelCase format in order to be used in JS/TS.
 *
 * Note that this is only a type helper and is not the actual IDL. The original
 * IDL can be found at `target/idl/bitkoko_gateway.json`.
 */
export type BitkokoGateway = {
  "address": "DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf",
  "metadata": {
    "name": "bitkokoGateway",
    "version": "0.1.0",
    "spec": "0.1.0",
    "description": "Bitkoko Gateway: migrate a retired Ethereum NFT to a Metaplex Core successor on Solana"
  },
  "instructions": [
    {
      "name": "addMetadataSet",
      "docs": [
        "The route's metadata authority approves a set of successor metadata (§6)."
      ],
      "discriminator": [
        46,
        43,
        160,
        159,
        98,
        60,
        58,
        74
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "metadataAuthority",
          "signer": true,
          "relations": [
            "route"
          ]
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "route.collection",
                "account": "route"
              }
            ]
          }
        },
        {
          "name": "metadataSet",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  116,
                  97,
                  100,
                  97,
                  116,
                  97,
                  45,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "route"
              },
              {
                "kind": "account",
                "path": "route.metadata_sets",
                "account": "route"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "root",
          "type": {
            "array": [
              "u8",
              32
            ]
          }
        }
      ]
    },
    {
      "name": "addSource",
      "docs": [
        "The admin records a reviewed source contract (§2)."
      ],
      "discriminator": [
        27,
        232,
        223,
        98,
        175,
        210,
        141,
        173
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "source",
          "writable": true
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "addSourceArgs"
            }
          }
        }
      ]
    },
    {
      "name": "applyAttesters",
      "docs": [
        "Anyone, once its wait is over: the proposed attester set takes effect."
      ],
      "discriminator": [
        247,
        203,
        161,
        97,
        4,
        151,
        246,
        39
      ],
      "accounts": [
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "admin",
          "writable": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "change",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  97,
                  116,
                  116,
                  101,
                  115,
                  116,
                  101,
                  114,
                  45,
                  99,
                  104,
                  97,
                  110,
                  103,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "cancelAttesterChange",
      "docs": [
        "The admin withdraws the proposed attester set."
      ],
      "discriminator": [
        252,
        235,
        212,
        219,
        186,
        141,
        150,
        154
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "change",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  97,
                  116,
                  116,
                  101,
                  115,
                  116,
                  101,
                  114,
                  45,
                  99,
                  104,
                  97,
                  110,
                  103,
                  101
                ]
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "claimMigration",
      "docs": [
        "Mints the successors of an attested retirement (§5)."
      ],
      "discriminator": [
        40,
        53,
        196,
        35,
        178,
        97,
        119,
        204
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "collection"
              }
            ]
          }
        },
        {
          "name": "metadataSet",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  116,
                  97,
                  100,
                  97,
                  116,
                  97,
                  45,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "route"
              },
              {
                "kind": "arg",
                "path": "args.set_index"
              }
            ]
          }
        },
        {
          "name": "statement",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  116,
                  101,
                  109,
                  101,
                  110,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "statement.digest",
                "account": "recordedStatement"
              },
              {
                "kind": "account",
                "path": "statement.attester_epoch",
                "account": "recordedStatement"
              }
            ]
          }
        },
        {
          "name": "ledger",
          "docs": [
            "The migration registered with `reserve_migration` before the retirement: a claim needs one."
          ],
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  108,
                  101,
                  100,
                  103,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "statement.holder",
                "account": "recordedStatement"
              }
            ]
          }
        },
        {
          "name": "recipient"
        },
        {
          "name": "collection",
          "writable": true,
          "relations": [
            "route"
          ]
        },
        {
          "name": "coreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "claimArgs"
            }
          }
        }
      ]
    },
    {
      "name": "closeRoute",
      "docs": [
        "The creator's Solana wallet closes the route to new retirements; claims stay open for the claim window (§8)."
      ],
      "discriminator": [
        181,
        73,
        209,
        236,
        88,
        251,
        42,
        148
      ],
      "accounts": [
        {
          "name": "collectionAuthority",
          "signer": true,
          "relations": [
            "route"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "route.collection",
                "account": "route"
              }
            ]
          }
        }
      ],
      "args": []
    },
    {
      "name": "initConfig",
      "docs": [
        "Once per deployment, by the upgrade authority: the admin, the cluster's genesis hash and the attesters."
      ],
      "discriminator": [
        23,
        235,
        115,
        232,
        168,
        96,
        1,
        231
      ],
      "accounts": [
        {
          "name": "authority",
          "writable": true,
          "signer": true
        },
        {
          "name": "program",
          "address": "DWTwJNJjRdnKXsWmjmYAS764GynVJssWq97WrCXkAiAf"
        },
        {
          "name": "programData"
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "initConfigArgs"
            }
          }
        }
      ]
    },
    {
      "name": "proposeAttesters",
      "docs": [
        "The admin proposes any other attester set. It can take effect after the claim window (§9)."
      ],
      "discriminator": [
        11,
        211,
        24,
        115,
        147,
        12,
        186,
        33
      ],
      "accounts": [
        {
          "name": "admin",
          "writable": true,
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "change",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  97,
                  116,
                  116,
                  101,
                  115,
                  116,
                  101,
                  114,
                  45,
                  99,
                  104,
                  97,
                  110,
                  103,
                  101
                ]
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "attesters",
          "type": {
            "vec": {
              "array": [
                "u8",
                32
              ]
            }
          }
        },
        {
          "name": "threshold",
          "type": "u8"
        }
      ]
    },
    {
      "name": "recordStatement",
      "docs": [
        "Records a balance statement that a threshold of the attesters signed (§4)."
      ],
      "discriminator": [
        95,
        31,
        15,
        135,
        210,
        14,
        240,
        115
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "statement",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  116,
                  101,
                  109,
                  101,
                  110,
                  116
                ]
              },
              {
                "kind": "arg",
                "path": "args.digest"
              },
              {
                "kind": "account",
                "path": "config.attester_epoch",
                "account": "config"
              }
            ]
          }
        },
        {
          "name": "instructions",
          "address": "Sysvar1nstructions1111111111111111111111111"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "statementArgs"
            }
          }
        }
      ]
    },
    {
      "name": "registerRoute",
      "docs": [
        "Opens a route, with the creator's Ethereum signature over its authorization (§6, §8)."
      ],
      "discriminator": [
        61,
        66,
        245,
        178,
        80,
        255,
        23,
        250
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "collectionAuthority",
          "docs": [
            "The creator's Solana wallet. It signs, so a route cannot be opened for a wallet nobody controls; it alone",
            "can close the route later. The collection's update authority is the route itself (§8)."
          ],
          "signer": true
        },
        {
          "name": "admin",
          "docs": [
            "Required, and must be the admin, for a source whose routes the admin registers."
          ],
          "signer": true,
          "optional": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "source"
        },
        {
          "name": "collection"
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "collection"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "registerRouteArgs"
            }
          }
        }
      ]
    },
    {
      "name": "reserveMigration",
      "docs": [
        "Registers a migration before its original is retired: the ledger is created, the route counts it as pending,",
        "and its approved metadata is checked against the claim's limits (§5)."
      ],
      "discriminator": [
        243,
        199,
        43,
        31,
        137,
        14,
        160,
        124
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "route.collection",
                "account": "route"
              }
            ]
          }
        },
        {
          "name": "metadataSet",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  109,
                  101,
                  116,
                  97,
                  100,
                  97,
                  116,
                  97,
                  45,
                  115,
                  101,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "route"
              },
              {
                "kind": "arg",
                "path": "args.set_index"
              }
            ]
          }
        },
        {
          "name": "recipient"
        },
        {
          "name": "ledger",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  108,
                  101,
                  100,
                  103,
                  101,
                  114
                ]
              },
              {
                "kind": "arg",
                "path": "args.retirement_address"
              }
            ]
          }
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": [
        {
          "name": "args",
          "type": {
            "defined": {
              "name": "reserveArgs"
            }
          }
        }
      ]
    },
    {
      "name": "sealRoute",
      "docs": [
        "Anyone, once a closed route's claim window has passed: the route hands the collection to the sealed key (§8)."
      ],
      "discriminator": [
        231,
        172,
        27,
        37,
        5,
        220,
        106,
        9
      ],
      "accounts": [
        {
          "name": "payer",
          "writable": true,
          "signer": true
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "collection"
              }
            ]
          }
        },
        {
          "name": "collection",
          "writable": true,
          "relations": [
            "route"
          ]
        },
        {
          "name": "sealedAuthority",
          "address": "6aGDizjvzL3tU286NaHCpBxfoDUzTgmB4mt8mRycRFdr"
        },
        {
          "name": "coreProgram",
          "address": "CoREENxT6tW1HoK8ypY1SxRMZTcVPm7R94rH4PZNhX7d"
        },
        {
          "name": "systemProgram",
          "address": "11111111111111111111111111111111"
        }
      ],
      "args": []
    },
    {
      "name": "setAttesters",
      "docs": [
        "The admin removes attesters or raises the threshold, at once (§9)."
      ],
      "discriminator": [
        128,
        0,
        241,
        150,
        15,
        95,
        22,
        40
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "attesters",
          "type": {
            "vec": {
              "array": [
                "u8",
                32
              ]
            }
          }
        },
        {
          "name": "threshold",
          "type": "u8"
        }
      ]
    },
    {
      "name": "setRoutePaused",
      "docs": [
        "The admin pauses or resumes a route's claims."
      ],
      "discriminator": [
        97,
        127,
        2,
        222,
        174,
        140,
        215,
        114
      ],
      "accounts": [
        {
          "name": "admin",
          "signer": true,
          "relations": [
            "config"
          ]
        },
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "route.collection",
                "account": "route"
              }
            ]
          }
        }
      ],
      "args": [
        {
          "name": "paused",
          "type": "bool"
        }
      ]
    },
    {
      "name": "settleMigration",
      "docs": [
        "Anyone, after a closed route's claim window: a registered migration whose retirement address holds no more",
        "than was claimed is settled, and stops holding the route open (§8)."
      ],
      "discriminator": [
        68,
        157,
        81,
        254,
        216,
        92,
        34,
        19
      ],
      "accounts": [
        {
          "name": "config",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  99,
                  111,
                  110,
                  102,
                  105,
                  103
                ]
              }
            ]
          }
        },
        {
          "name": "route",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  114,
                  111,
                  117,
                  116,
                  101
                ]
              },
              {
                "kind": "account",
                "path": "route.collection",
                "account": "route"
              }
            ]
          },
          "relations": [
            "ledger"
          ]
        },
        {
          "name": "ledger",
          "writable": true,
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  108,
                  101,
                  100,
                  103,
                  101,
                  114
                ]
              },
              {
                "kind": "account",
                "path": "ledger.retirement_address",
                "account": "migrationLedger"
              }
            ]
          }
        },
        {
          "name": "statement",
          "pda": {
            "seeds": [
              {
                "kind": "const",
                "value": [
                  98,
                  107,
                  103,
                  119,
                  45,
                  118,
                  49
                ]
              },
              {
                "kind": "const",
                "value": [
                  115,
                  116,
                  97,
                  116,
                  101,
                  109,
                  101,
                  110,
                  116
                ]
              },
              {
                "kind": "account",
                "path": "statement.digest",
                "account": "recordedStatement"
              },
              {
                "kind": "account",
                "path": "statement.attester_epoch",
                "account": "recordedStatement"
              }
            ]
          }
        }
      ],
      "args": []
    }
  ],
  "accounts": [
    {
      "name": "attesterChange",
      "discriminator": [
        198,
        17,
        14,
        86,
        200,
        34,
        202,
        146
      ]
    },
    {
      "name": "config",
      "discriminator": [
        155,
        12,
        170,
        224,
        30,
        250,
        204,
        130
      ]
    },
    {
      "name": "metadataSet",
      "discriminator": [
        69,
        211,
        193,
        55,
        228,
        36,
        233,
        181
      ]
    },
    {
      "name": "migrationLedger",
      "discriminator": [
        105,
        12,
        29,
        248,
        4,
        216,
        38,
        219
      ]
    },
    {
      "name": "recordedStatement",
      "discriminator": [
        99,
        128,
        105,
        90,
        27,
        248,
        224,
        64
      ]
    },
    {
      "name": "route",
      "discriminator": [
        80,
        179,
        58,
        115,
        52,
        19,
        146,
        134
      ]
    },
    {
      "name": "sourceContract",
      "discriminator": [
        107,
        188,
        224,
        43,
        81,
        15,
        16,
        129
      ]
    }
  ],
  "events": [
    {
      "name": "attesterChangeCancelled",
      "discriminator": [
        174,
        19,
        161,
        204,
        83,
        159,
        49,
        230
      ]
    },
    {
      "name": "attesterChangeProposed",
      "discriminator": [
        241,
        221,
        191,
        116,
        1,
        235,
        98,
        154
      ]
    },
    {
      "name": "attestersSet",
      "discriminator": [
        19,
        4,
        4,
        155,
        179,
        168,
        104,
        28
      ]
    },
    {
      "name": "configInitialized",
      "discriminator": [
        181,
        49,
        200,
        156,
        19,
        167,
        178,
        91
      ]
    },
    {
      "name": "metadataSetAdded",
      "discriminator": [
        174,
        244,
        143,
        107,
        8,
        122,
        85,
        246
      ]
    },
    {
      "name": "migrated",
      "discriminator": [
        2,
        66,
        164,
        53,
        158,
        122,
        128,
        236
      ]
    },
    {
      "name": "migrationReserved",
      "discriminator": [
        9,
        19,
        37,
        209,
        207,
        202,
        34,
        95
      ]
    },
    {
      "name": "migrationSettled",
      "discriminator": [
        99,
        228,
        121,
        80,
        232,
        82,
        93,
        169
      ]
    },
    {
      "name": "routeClosed",
      "discriminator": [
        161,
        238,
        138,
        129,
        53,
        133,
        146,
        167
      ]
    },
    {
      "name": "routePauseSet",
      "discriminator": [
        172,
        177,
        170,
        254,
        211,
        90,
        230,
        143
      ]
    },
    {
      "name": "routeRegistered",
      "discriminator": [
        227,
        49,
        30,
        181,
        188,
        3,
        26,
        41
      ]
    },
    {
      "name": "routeSealed",
      "discriminator": [
        55,
        2,
        209,
        237,
        86,
        78,
        43,
        26
      ]
    },
    {
      "name": "sourceAdded",
      "discriminator": [
        198,
        248,
        125,
        41,
        104,
        39,
        181,
        164
      ]
    },
    {
      "name": "statementRecorded",
      "discriminator": [
        29,
        37,
        124,
        79,
        156,
        224,
        91,
        107
      ]
    }
  ],
  "errors": [
    {
      "code": 6000,
      "name": "notUpgradeAuthority",
      "msg": "Only the program's upgrade authority can initialise the Gateway"
    },
    {
      "code": 6001,
      "name": "adminIsUpgradeAuthority",
      "msg": "The admin must be a different key from the upgrade authority"
    },
    {
      "code": 6002,
      "name": "badAttesterSet",
      "msg": "Attesters: 1 to 10 distinct non-zero keys, and a threshold from 1 to their number"
    },
    {
      "code": 6003,
      "name": "badReleaseDelay",
      "msg": "The release delay cannot be negative"
    },
    {
      "code": 6004,
      "name": "notAdmin",
      "msg": "Only the admin can do this"
    },
    {
      "code": 6005,
      "name": "notMetadataAuthority",
      "msg": "Only the route's metadata authority can add metadata sets"
    },
    {
      "code": 6006,
      "name": "badSourceKind",
      "msg": "An ERC-1155 source needs a copy limit of at least 1"
    },
    {
      "code": 6007,
      "name": "notCoreCollection",
      "msg": "The account is not a Metaplex Core collection"
    },
    {
      "code": 6008,
      "name": "collectionShape",
      "msg": "The collection does not have the route shape of GATEWAY-SPEC §8"
    },
    {
      "code": 6009,
      "name": "collectionAlreadyMinted",
      "msg": "The collection already has pieces; a route starts from an empty collection"
    },
    {
      "code": 6010,
      "name": "wrongCollectionAuthority",
      "msg": "The collection's update authority is not this route"
    },
    {
      "code": 6011,
      "name": "lineBreak",
      "msg": "The collection's name or URI contains a line break"
    },
    {
      "code": 6012,
      "name": "badCreatorSignature",
      "msg": "The route authorization is not signed by the named creator (or its signature is malformed or high-S)"
    },
    {
      "code": 6013,
      "name": "adminRequired",
      "msg": "Routes on this source are registered by the admin, after its review"
    },
    {
      "code": 6014,
      "name": "routePaused",
      "msg": "The route is paused"
    },
    {
      "code": 6015,
      "name": "badCount",
      "msg": "A claim mints 1 to 10 copies"
    },
    {
      "code": 6016,
      "name": "wrongCreator",
      "msg": "The token ID's encoded creator is not this route's creator"
    },
    {
      "code": 6017,
      "name": "noCopiesAllowed",
      "msg": "The token ID allows no copies"
    },
    {
      "code": 6018,
      "name": "wrongRetirementAddress",
      "msg": "The statement's holder is not the retirement address for this route, recipient and token"
    },
    {
      "code": 6019,
      "name": "notEnoughAttesters",
      "msg": "Not enough configured attesters signed this statement"
    },
    {
      "code": 6020,
      "name": "overClaim",
      "msg": "More copies than the statement proves, or than the token allows"
    },
    {
      "code": 6021,
      "name": "metadataNotApproved",
      "msg": "The metadata is not in this metadata set"
    },
    {
      "code": 6022,
      "name": "tooLong",
      "msg": "The name, URI or proof is too long"
    },
    {
      "code": 6023,
      "name": "transferVetoAttached",
      "msg": "An external plugin adapter (a possible transfer veto) is attached to the collection"
    },
    {
      "code": 6024,
      "name": "wrongSuccessorAccount",
      "msg": "A successor account is missing or is not the expected address"
    },
    {
      "code": 6025,
      "name": "wrongDigest",
      "msg": "The digest given is not the statement's digest"
    },
    {
      "code": 6026,
      "name": "wrongSource",
      "msg": "The statement is about another source contract or standard than this route's"
    },
    {
      "code": 6027,
      "name": "staleStatement",
      "msg": "The statement was recorded under an attester set that has since been replaced"
    },
    {
      "code": 6028,
      "name": "claimWindowTooShort",
      "msg": "The claim window cannot be negative, and is at least seven days on mainnet"
    },
    {
      "code": 6029,
      "name": "notCollectionAuthority",
      "msg": "Only the route's collection authority (the creator's Solana wallet) can close it"
    },
    {
      "code": 6030,
      "name": "routeAlreadyClosed",
      "msg": "The route is already closed"
    },
    {
      "code": 6031,
      "name": "routeNotClosed",
      "msg": "Only a closed route can be sealed"
    },
    {
      "code": 6032,
      "name": "claimWindowOpen",
      "msg": "The route's claim window has not passed yet"
    },
    {
      "code": 6033,
      "name": "routeSealed",
      "msg": "The route is sealed: no successor can be minted into its collection any more"
    },
    {
      "code": 6034,
      "name": "routeClosed",
      "msg": "The route is closed: no new migration can be registered on it"
    },
    {
      "code": 6035,
      "name": "wrongReservation",
      "msg": "The retirement address given is not the one this route, recipient and token derive"
    },
    {
      "code": 6036,
      "name": "migrationsPending",
      "msg": "Registered migrations on this route are not settled yet; it cannot be sealed until they are"
    },
    {
      "code": 6037,
      "name": "alreadySettled",
      "msg": "This migration is settled already"
    },
    {
      "code": 6038,
      "name": "routeNotClosedForSettlement",
      "msg": "Only a closed route's migrations are settled"
    },
    {
      "code": 6039,
      "name": "statementBeforeCutoff",
      "msg": "A settling statement must be about a block after the route's claim window"
    },
    {
      "code": 6040,
      "name": "unclaimedBalance",
      "msg": "The retirement address holds more than was claimed: claim it (anyone can, for its recipient) before settling"
    },
    {
      "code": 6041,
      "name": "statementExpired",
      "msg": "The statement is about a block more than six hours old: ask the attesters for a new one"
    },
    {
      "code": 6042,
      "name": "statementFromFuture",
      "msg": "The statement is about a block Solana's clock has not reached"
    },
    {
      "code": 6043,
      "name": "mainnetThresholdTooLow",
      "msg": "On mainnet at least two attesters must sign each statement"
    },
    {
      "code": 6044,
      "name": "attesterChangeMustWait",
      "msg": "A new attester or a lower threshold is proposed first, and takes effect only after the claim window"
    },
    {
      "code": 6045,
      "name": "attesterChangeOutdated",
      "msg": "The attesters changed while this proposal waited: cancel it and propose again"
    }
  ],
  "types": [
    {
      "name": "addSourceArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "kind",
            "type": {
              "defined": {
                "name": "sourceKind"
              }
            }
          },
          {
            "name": "reviewSha256",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "attesterChange",
      "docs": [
        "A new attester set the admin proposed, waiting out the claim window before it can take effect (§9). It exists only",
        "while it waits, so whether a change is coming, which, and from when, is one account to read."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "attesters",
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          },
          {
            "name": "threshold",
            "type": "u8"
          },
          {
            "name": "attesterEpoch",
            "docs": [
              "`Config::attester_epoch` when it was proposed. It cannot replace any later set."
            ],
            "type": "u32"
          },
          {
            "name": "effectiveAt",
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "attesterChangeCancelled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "effectiveAt",
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "attesterChangeProposed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "threshold",
            "type": "u8"
          },
          {
            "name": "attesters",
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          },
          {
            "name": "effectiveAt",
            "docs": [
              "The earliest it can take effect."
            ],
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "attestersSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "threshold",
            "type": "u8"
          },
          {
            "name": "attesters",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "claimArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "count",
            "docs": [
              "Copies to mint now, 1 to 10. The rest stay claimable for the same recipient."
            ],
            "type": "u8"
          },
          {
            "name": "name",
            "docs": [
              "The approved metadata (§6) and its proof against metadata set `set_index`."
            ],
            "type": "string"
          },
          {
            "name": "uri",
            "type": "string"
          },
          {
            "name": "contentSha256",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "setIndex",
            "type": "u32"
          },
          {
            "name": "proof",
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          }
        ]
      }
    },
    {
      "name": "config",
      "docs": [
        "One per deployment: who administers it, which cluster it is on, and who attests Ethereum facts."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "genesisHash",
            "docs": [
              "The cluster's genesis hash, given at initialisation: a program cannot read it (§3)."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "attesters",
            "docs": [
              "ed25519 keys of the attesters."
            ],
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          },
          {
            "name": "threshold",
            "docs": [
              "How many distinct attesters must sign one statement."
            ],
            "type": "u8"
          },
          {
            "name": "attesterEpoch",
            "docs": [
              "Changes whenever the attesters change, so a statement recorded under a replaced set can no longer be used."
            ],
            "type": "u32"
          },
          {
            "name": "releaseDelay",
            "docs": [
              "Seconds a release of a remote offer would wait before it takes effect (§7). For amendment A5, which is not built:",
              "no instruction reads it, and it protects no migration."
            ],
            "type": "i64"
          },
          {
            "name": "claimWindow",
            "docs": [
              "Seconds claims stay open after a route closes (and after any resume from a pause) before it can be sealed",
              "(§8). At least `MIN_MAINNET_CLAIM_WINDOW` on mainnet."
            ],
            "type": "i64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "configInitialized",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "upgradeAuthority",
            "type": "pubkey"
          },
          {
            "name": "threshold",
            "type": "u8"
          },
          {
            "name": "attesters",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "initConfigArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "admin",
            "type": "pubkey"
          },
          {
            "name": "genesisHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "attesters",
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          },
          {
            "name": "threshold",
            "type": "u8"
          },
          {
            "name": "releaseDelay",
            "type": "i64"
          },
          {
            "name": "claimWindow",
            "docs": [
              "Seconds claims stay open after a route closes (§8). At least seven days on mainnet."
            ],
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "metadataSet",
      "docs": [
        "An append-only approval of successor metadata: a Merkle root over metadata leaves (§6)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u32"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "metadataSetAdded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "index",
            "type": "u32"
          },
          {
            "name": "root",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "migrated",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "retirementAddress",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "firstCopy",
            "type": "u64"
          },
          {
            "name": "count",
            "type": "u8"
          },
          {
            "name": "blockNumber",
            "type": "u64"
          },
          {
            "name": "blockHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "migrationLedger",
      "docs": [
        "One registered migration: created by `reserve_migration` before the original is retired, then what has been",
        "claimed against its retirement address (§5). It never expires. While it is not settled, its route cannot be",
        "sealed, so a retirement registered before the route closed can always be claimed."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "retirementAddress",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "claimed",
            "type": "u64"
          },
          {
            "name": "settled",
            "docs": [
              "Everything it can ever claim is claimed (the token's copy limit), or the attesters showed, after the route's",
              "claim window, that its retirement address holds no more than was claimed."
            ],
            "type": "bool"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "migrationReserved",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "retirementAddress",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "recipient",
            "type": "pubkey"
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "migrationSettled",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "retirementAddress",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "claimed",
            "type": "u64"
          }
        ]
      }
    },
    {
      "name": "recordedStatement",
      "docs": [
        "A balance statement (§4) that a threshold of the attesters signed, recorded once per attester set so claims can",
        "rely on it. Its address includes the attester epoch: after the attesters change, the current set can record the",
        "same statement again. Recording and claiming are separate transactions because the signatures and a claim do not",
        "fit in one (§5)."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "digest",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "standard",
            "type": "u8"
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "holder",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "quantity",
            "type": "u64"
          },
          {
            "name": "blockNumber",
            "type": "u64"
          },
          {
            "name": "blockHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "blockTimestamp",
            "type": "u64"
          },
          {
            "name": "nextBlockTimestamp",
            "type": "u64"
          },
          {
            "name": "attesterEpoch",
            "docs": [
              "The attester set it was recorded under (`Config::attester_epoch`)."
            ],
            "type": "u32"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "registerRouteArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "creator",
            "docs": [
              "The Ethereum creator named in the authorization."
            ],
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "collectionMetadataSha256",
            "docs": [
              "sha256 of the collection's metadata JSON, as the creator signed it."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "metadataAuthority",
            "type": "pubkey"
          },
          {
            "name": "nonce",
            "type": "u64"
          },
          {
            "name": "signature",
            "docs": [
              "The creator's EIP-191 signature over the route authorization: r | s | v."
            ],
            "type": {
              "array": [
                "u8",
                65
              ]
            }
          }
        ]
      }
    },
    {
      "name": "reserveArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "retirementAddress",
            "docs": [
              "The retirement address this route, recipient and token derive (§3); the program recomputes and compares it."
            ],
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "setIndex",
            "docs": [
              "The approved metadata the successor will carry, and its proof against metadata set `set_index` (§6)."
            ],
            "type": "u32"
          },
          {
            "name": "name",
            "type": "string"
          },
          {
            "name": "uri",
            "type": "string"
          },
          {
            "name": "contentSha256",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "proof",
            "type": {
              "vec": {
                "array": [
                  "u8",
                  32
                ]
              }
            }
          }
        ]
      }
    },
    {
      "name": "route",
      "docs": [
        "A migration route: one source contract (and, for creator-encoded IDs, one creator) into one Core collection."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "collection",
            "type": "pubkey"
          },
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "kind",
            "type": {
              "defined": {
                "name": "sourceKind"
              }
            }
          },
          {
            "name": "creator",
            "docs": [
              "The Ethereum creator who signed the route authorization."
            ],
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "collectionAuthority",
            "docs": [
              "The creator's Solana wallet, which signed the route and alone can close it (§8). The collection's update",
              "authority is the route itself until the route is sealed, so nobody can stop the Gateway minting what was",
              "retired before the close."
            ],
            "type": "pubkey"
          },
          {
            "name": "metadataAuthority",
            "docs": [
              "Adds metadata sets (§6)."
            ],
            "type": "pubkey"
          },
          {
            "name": "royaltyBasisPoints",
            "docs": [
              "0 when the collection has no royalties."
            ],
            "type": "u16"
          },
          {
            "name": "royaltyWallet",
            "type": "pubkey"
          },
          {
            "name": "collectionMetadataSha256",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "authorizationDigest",
            "docs": [
              "The EIP-191 digest the creator signed, so anyone can check the authorization later."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "nonce",
            "type": "u64"
          },
          {
            "name": "metadataSets",
            "docs": [
              "How many metadata sets exist; the next one's index."
            ],
            "type": "u32"
          },
          {
            "name": "paused",
            "type": "bool"
          },
          {
            "name": "closedAt",
            "docs": [
              "When the creator closed the route to new retirements; 0 while it is open."
            ],
            "type": "i64"
          },
          {
            "name": "resumedAt",
            "docs": [
              "When the admin last resumed it from a pause; the claim window restarts then, so a pause cannot eat it."
            ],
            "type": "i64"
          },
          {
            "name": "pending",
            "docs": [
              "Registered migrations not settled yet. The route cannot be sealed while any is pending (Codex re-review R1)."
            ],
            "type": "u64"
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "routeClosed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "closedAt",
            "type": "i64"
          },
          {
            "name": "sealableFrom",
            "docs": [
              "The earliest the route can be sealed, if it is not paused before then."
            ],
            "type": "i64"
          }
        ]
      }
    },
    {
      "name": "routePauseSet",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "paused",
            "type": "bool"
          }
        ]
      }
    },
    {
      "name": "routeRegistered",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "collection",
            "type": "pubkey"
          },
          {
            "name": "creator",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "authorizationDigest",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "routeSealed",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "route",
            "type": "pubkey"
          },
          {
            "name": "collection",
            "type": "pubkey"
          }
        ]
      }
    },
    {
      "name": "sourceAdded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "reviewSha256",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "sourceContract",
      "docs": [
        "A source contract that passed the review of §2. Only reviewed contracts get routes."
      ],
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "kind",
            "type": {
              "defined": {
                "name": "sourceKind"
              }
            }
          },
          {
            "name": "reviewSha256",
            "docs": [
              "sha256 of the review record in the repository, so the route can be traced to why the contract was accepted."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "bump",
            "type": "u8"
          }
        ]
      }
    },
    {
      "name": "sourceKind",
      "docs": [
        "How a reviewed source contract's tokens are counted, and who may open routes on it (§2, §6)."
      ],
      "type": {
        "kind": "enum",
        "variants": [
          {
            "name": "erc721"
          },
          {
            "name": "erc1155",
            "fields": [
              {
                "name": "copiesPerToken",
                "type": "u64"
              }
            ]
          },
          {
            "name": "creatorEncoded1155"
          }
        ]
      }
    },
    {
      "name": "statementArgs",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "chainId",
            "type": "u64"
          },
          {
            "name": "contract",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "standard",
            "type": "u8"
          },
          {
            "name": "tokenId",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "holder",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "quantity",
            "type": "u64"
          },
          {
            "name": "blockNumber",
            "type": "u64"
          },
          {
            "name": "blockHash",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "blockTimestamp",
            "type": "u64"
          },
          {
            "name": "nextBlockTimestamp",
            "type": "u64"
          },
          {
            "name": "digest",
            "docs": [
              "sha256 of the statement (§4): the account's seed. Checked against the fields."
            ],
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          }
        ]
      }
    },
    {
      "name": "statementRecorded",
      "type": {
        "kind": "struct",
        "fields": [
          {
            "name": "statement",
            "type": "pubkey"
          },
          {
            "name": "digest",
            "type": {
              "array": [
                "u8",
                32
              ]
            }
          },
          {
            "name": "holder",
            "type": {
              "array": [
                "u8",
                20
              ]
            }
          },
          {
            "name": "quantity",
            "type": "u64"
          },
          {
            "name": "blockNumber",
            "type": "u64"
          }
        ]
      }
    }
  ]
};
